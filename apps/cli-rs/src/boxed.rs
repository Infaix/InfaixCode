//! `infaix box-run`: runs one command in a box on Windows. The engine starts it; nobody types it.
//!
//! The command gets a token of low integrity without privileges. Windows then refuses it every write to anything that
//! is not marked low, and it cannot touch other programs. The project and a private temp folder are marked low, folders
//! with keys are marked "not readable from below". The idea follows DeepSeek Harness. It needs no administrator.
//! What it cannot do: stop reads of other files, stop the network, or fence in a disk without permissions (FAT32, exFAT).
#![cfg(windows)]
use std::ffi::{OsStr, c_void};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, LocalFree, SetHandleInformation, WAIT_OBJECT_0};
use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW, GetNamedSecurityInfoW, SE_FILE_OBJECT, SetSecurityInfo,
};
use windows_sys::Win32::Security::{
    ACL, CreateRestrictedToken, DISABLE_MAX_PRIVILEGE, GetLengthSid, GetSecurityDescriptorSacl, LABEL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SID_AND_ATTRIBUTES, SetTokenInformation, TOKEN_ADJUST_DEFAULT, TOKEN_ASSIGN_PRIMARY,
    TOKEN_DUPLICATE, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TokenIntegrityLevel,
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle, GetVolumeInformationW,
    GetVolumePathNameW, OPEN_EXISTING, READ_CONTROL, WRITE_OWNER,
};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation, SetInformationJobObject,
};
use windows_sys::Win32::System::Threading::{CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, INFINITE, OpenProcessToken, PROCESS_INFORMATION, ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOW, WaitForSingleObject};

/// The box itself failed. No shell ends with this and these words, so it is not taken for the command's own result.
pub const BROKEN: i32 = 125;
/// Low integrity, for everything below as well. Anyone may write here, the box too.
const LOW: &str = "S:(ML;OICI;NW;;;LW)";
/// Neither written nor read by anything of lower integrity. Your own programs notice nothing.
const HIDDEN: &str = "S:(ML;OICI;NWNR;;;ME)";
const HIDDEN_FILE: &str = "S:(ML;;NWNR;;;ME)";
/// What a folder has without a mark.
const USUAL: &str = "S:(ML;OICI;NW;;;ME)";
const FILE_PERSISTENT_ACLS: u32 = 8;

fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain(Some(0)).collect()
}

fn last(what: &str) -> String {
    format!("{what} (Windows error {})", unsafe { GetLastError() })
}

/// Whether the disk keeps permissions. A USB stick usually does not.
pub fn has_permissions(path: &Path) -> bool {
    let mut volume = [0u16; 512];
    let mut flags = 0;
    unsafe { GetVolumePathNameW(wide(path).as_ptr(), volume.as_mut_ptr(), 512) != 0 && GetVolumeInformationW(volume.as_ptr(), null_mut(), 0, null_mut(), null_mut(), &mut flags, null_mut(), 0) != 0 && flags & FILE_PERSISTENT_ACLS != 0 }
}

fn label_of(path: &[u16]) -> Option<String> {
    unsafe {
        let mut found: PSECURITY_DESCRIPTOR = null_mut();
        if GetNamedSecurityInfoW(path.as_ptr(), SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, null_mut(), null_mut(), null_mut(), null_mut(), &mut found) != 0 {
            return None;
        }
        let (mut text, mut length) = (null_mut(), 0);
        let read = ConvertSecurityDescriptorToStringSecurityDescriptorW(found, 1, LABEL_SECURITY_INFORMATION, &mut text, &mut length) != 0;
        let label = read.then(|| String::from_utf16_lossy(std::slice::from_raw_parts(text, length as usize)).trim_end_matches('\0').to_string());
        LocalFree(text as *mut c_void);
        LocalFree(found);
        label
    }
}

/// Marks a folder and everything in it. Done once: the mark stays, and new files take it over. Never through a link: a
/// boxed command can turn an empty folder of its own into one that leads anywhere.
fn mark(path: &Path, label: &str) -> Result<(), String> {
    let name = wide(path);
    let place = unsafe { CreateFileW(name.as_ptr(), FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_OWNER, FILE_SHARE_READ | FILE_SHARE_WRITE, null(), OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, null_mut()) };
    if place == INVALID_HANDLE_VALUE {
        return Err(last(&format!("{} could not be opened", path.display())));
    }
    let done = mark_open(place, &name, path, label);
    unsafe { CloseHandle(place) };
    done
}

fn mark_open(place: HANDLE, name: &[u16], path: &Path, label: &str) -> Result<(), String> {
    let mut about: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(place, &mut about) } == 0 || about.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(format!("{} is a link to another place", path.display()));
    }
    let wanted = label.trim_start_matches("S:");
    // Windows may add its own flags in front, such as "AI".
    if label_of(name).is_some_and(|now| now.contains(wanted)) {
        return Ok(());
    }
    unsafe {
        let mut made: PSECURITY_DESCRIPTOR = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(label).as_ptr(), 1, &mut made, null_mut()) == 0 {
            return Err(last("the mark could not be made"));
        }
        let (mut present, mut acl, mut default): (i32, *mut ACL, i32) = (0, null_mut(), 0);
        GetSecurityDescriptorSacl(made, &mut present, &mut acl, &mut default);
        let code = SetSecurityInfo(place, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, null_mut(), null_mut(), null(), acl);
        LocalFree(made);
        if code == 0 { Ok(()) } else { Err(format!("{} could not be marked (Windows error {code})", path.display())) }
    }
}

fn low_token() -> Result<HANDLE, String> {
    unsafe {
        let mut own: HANDLE = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT | TOKEN_ASSIGN_PRIMARY, &mut own) == 0 {
            return Err(last("the token could not be opened"));
        }
        let mut less: HANDLE = null_mut();
        let made = CreateRestrictedToken(own, DISABLE_MAX_PRIVILEGE, 0, null(), 0, null(), 0, null(), &mut less);
        CloseHandle(own);
        if made == 0 {
            return Err(last("the token could not be limited"));
        }
        let mut sid: PSID = null_mut();
        if ConvertStringSidToSidW(wide("S-1-16-4096").as_ptr(), &mut sid) == 0 {
            return Err(last("the low level is unknown"));
        }
        const SE_GROUP_INTEGRITY: u32 = 0x20;
        let level = TOKEN_MANDATORY_LABEL { Label: SID_AND_ATTRIBUTES { Sid: sid, Attributes: SE_GROUP_INTEGRITY } };
        let set = SetTokenInformation(less, TokenIntegrityLevel, &level as *const _ as *const c_void, size_of::<TOKEN_MANDATORY_LABEL>() as u32 + GetLengthSid(sid));
        LocalFree(sid);
        if set == 0 { Err(last("the token could not be lowered")) } else { Ok(less) }
    }
}

/// Runs `command` through cmd and gives back its exit code. The streams are this program's own.
pub fn run(command: &str, root: &Path, temp: &Path, hide: &[&Path]) -> Result<i32, String> {
    std::fs::create_dir_all(temp).map_err(|err| format!("the box has no temp folder: {err}"))?;
    mark(temp, LOW)?;
    if has_permissions(root) {
        mark(root, LOW)?;
    }
    for place in hide.iter().filter(|place| place.exists() && has_permissions(place)) {
        // A box that can read keys is not one worth having. A file that is gone a moment later is no reason to stop.
        // Yours may be a link, for instance into OneDrive: then the real one is closed.
        let real = std::fs::canonicalize(place).unwrap_or_else(|_| place.to_path_buf());
        match mark(&real, if place.is_dir() { HIDDEN } else { HIDDEN_FILE }) {
            Err(err) if place.exists() => return Err(err),
            _ => {}
        }
    }
    let token = low_token()?;
    let shell = std::env::var("ComSpec").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".into());
    let mut line = wide(format!("\"{shell}\" /d /s /c \"{command}\""));
    unsafe {
        // Everything the command starts ends with it, or with this program.
        let job = CreateJobObjectW(null(), null());
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if job.is_null() || SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits as *const _ as *const c_void, size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32) == 0 {
            return Err(last("the box could not be closed off"));
        }
        let mut start: STARTUPINFOW = std::mem::zeroed();
        start.cb = size_of::<STARTUPINFOW>() as u32;
        start.dwFlags = STARTF_USESTDHANDLES;
        (start.hStdInput, start.hStdOutput, start.hStdError) = (GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE), GetStdHandle(STD_ERROR_HANDLE));
        for stream in [start.hStdInput, start.hStdOutput, start.hStdError] {
            SetHandleInformation(stream, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        }
        let mut made: PROCESS_INFORMATION = std::mem::zeroed();
        let started = CreateProcessAsUserW(token, wide(&shell).as_ptr(), line.as_mut_ptr(), null(), null(), 1, CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT, null(), wide(root).as_ptr(), &start, &mut made);
        CloseHandle(token);
        if started == 0 {
            return Err(last("the command did not start"));
        }
        if AssignProcessToJobObject(job, made.hProcess) == 0 {
            windows_sys::Win32::System::Threading::TerminateProcess(made.hProcess, BROKEN as u32);
            return Err(last("the command could not be put into the box"));
        }
        ResumeThread(made.hThread);
        let mut code = BROKEN as u32;
        if WaitForSingleObject(made.hProcess, INFINITE) != WAIT_OBJECT_0 || GetExitCodeProcess(made.hProcess, &mut code) == 0 {
            return Err(last("the command was lost"));
        }
        CloseHandle(job);
        Ok(code as i32)
    }
}

/// `box-run` takes what to do from the environment, so no quoting can change it: INFAIX_BOX_COMMAND, _ROOT, _TEMP and
/// _HIDE (one folder a line). `box-check <folder>` says whether the folder's disk keeps permissions.
pub fn main(args: &[String]) -> i32 {
    if args[0] == "box-check" {
        println!("{}", args.get(1).is_some_and(|folder| has_permissions(Path::new(folder))));
        return 0;
    }
    if args[0] == "box-clear" {
        let folder = Path::new(args.get(1).map_or("", String::as_str));
        // Only a mark of ours is taken off.
        let marked = label_of(&wide(folder)).is_some_and(|label| label.contains(LOW.trim_start_matches("S:")));
        return i32::from(marked && mark(folder, USUAL).is_err());
    }
    let take = |name: &str| {
        let value = std::env::var(name).unwrap_or_default();
        // One thread runs here, so nothing reads the environment meanwhile.
        unsafe { std::env::remove_var(name) };
        value
    };
    let (command, root, temp, hide) = (take("INFAIX_BOX_COMMAND"), take("INFAIX_BOX_ROOT"), take("INFAIX_BOX_TEMP"), take("INFAIX_BOX_HIDE"));
    let hide: Vec<&Path> = hide.lines().filter(|line| !line.is_empty()).map(Path::new).collect();
    if command.is_empty() || !Path::new(&root).is_dir() || !Path::new(&temp).is_absolute() {
        eprintln!("infaix box: nothing to run");
        return BROKEN;
    }
    match run(&command, Path::new(&root), Path::new(&temp), &hide) {
        Ok(code) => code,
        Err(err) => {
            eprintln!("infaix box: {err}");
            BROKEN
        }
    }
}

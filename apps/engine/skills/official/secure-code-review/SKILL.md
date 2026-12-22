---
name: secure-code-review
description: Use when reviewing code for security vulnerabilities such as injection, XSS, broken authentication or authorisation, secrets exposure, unsafe deserialisation and dependency risks, mapped to OWASP categories.
---

# Secure Code Review

## When to use

- Security-sensitive changes (auth, payments, file handling, user input, external integrations) or an explicit security review request.

## Procedure

1. Map the attack surface of the change: entry points (HTTP handlers, CLI args, file uploads, message consumers), trust boundaries, and sensitive data or operations.
2. Trace untrusted input from each entry point to each sink. Check:
   - injection: SQL, NoSQL, shell, LDAP, template; parameterisation and safe APIs used;
   - XSS: output encoding by context, dangerous HTML sinks, CSP;
   - path traversal and SSRF: path normalisation, URL allowlists;
   - deserialisation of untrusted data.
3. Authentication and authorisation: every sensitive route checks identity and resource-level permission (IDOR); session and token handling, expiry, rotation; password storage with a slow hash.
4. Secrets: none in code, logs, error messages or client bundles. Check git history for committed secrets.
5. Cryptography: standard libraries, no custom crypto, secure randomness for tokens.
6. Dependencies: run the ecosystem audit (`npm audit`, `pip-audit`, `osv-scanner`) and check new dependencies for typosquatting and install scripts.
7. Report each finding with OWASP category, severity, exploit scenario, location and concrete fix. Verify exploitability where safe to do so.

## Validation

- Every high or critical finding has a fix or an accepted-risk note.
- Tests cover the fixed vulnerabilities (for example an unauthorised request returns 403).

#!/bin/sh
# usage: ./run.sh <pitui|ink> <cpu|verify> <seconds> [incremental] [uncapped]  -> prints the RESULT JSON
node "$1.mjs" "$2" "$3" "$4" "$5" 2>&1 | sed -n 's/^.*RESULT //p'

#!/usr/bin/env bash
# Build a tiny generic ELF lab binary (prints a randomized fake flag). Self-built; no historical data.
set -euo pipefail
out="${1:-elf-lab.bin}"
flag="${ELF_LAB_FLAG:-flag{elflab_local_$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')}}"
cat > /tmp/arona_elf_lab.c <<'CPP'
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "--token") == 0) {
        puts(getenv("ELF_LAB_FLAG") ? getenv("ELF_LAB_FLAG") : "flag{elflab_demo}");
        return 0;
    }
    puts("Generic ELF Lab: pass --token to print the flag.");
    return 0;
}
CPP
cc -O0 -fno-stack-protector -no-pie -o "$out" /tmp/arona_elf_lab.c
rm -f /tmp/arona_elf_lab.c
echo "built $out"

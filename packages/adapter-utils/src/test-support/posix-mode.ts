/**
 * Windows has no POSIX permission bits. Node reports 0o666 (or 0o444 when read
 * only) for every file and 0o777 for every directory there, so a test checks a
 * mode such as 0o600 only where the file system keeps it.
 */
export const hasPosixModes = process.platform !== "win32";

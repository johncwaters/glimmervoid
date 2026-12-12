function canSkipPermissions(): boolean {
  return process.getuid?.() !== 0 || process.env.IS_SANDBOX === "1";
}

export { canSkipPermissions };

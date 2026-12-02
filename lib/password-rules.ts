/** Validates account passwords for sign-up and password updates. */
export function passwordProblem(password: string): string | null {
  if (!password || password.length < 8) {
    return "Use a password with at least 8 characters.";
  }
  if (/^\d+$/.test(password.trim())) {
    return "Password cannot contain only numbers. Include at least one letter or symbol.";
  }
  return null;
}

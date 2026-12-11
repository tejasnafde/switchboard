export function googleClientUpdate(
  clientId: string,
  clientSecret: string,
): { clientId: string; clientSecret?: string } {
  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
  }
}

/* A file handed to /api/race-intake/upload comes back as a path. A friend's
   (behind the accounts gate) is inside their own root, and the backend deletes
   it once a request has used it; the owner's is absolute and stays. A dialog
   must not send a used one again: it drops it and asks for the file. */

export const singleUse = (u: { path: string }): boolean => !u.path.startsWith("/");

/** The uploads a refusal is about — empty when it is about something else.
    The server names the path it could not find. */
export function refusedUploads<T extends { path: string }>(message: string, sent: readonly T[]): T[] {
  if (!/an upload is deleted once it has been used/.test(message)) return [];
  const named = sent.filter((u) => message.includes(u.path));
  return named.length ? named : sent.filter(singleUse);
}

export const addAgain = (names: readonly string[]): string =>
  `Add ${names.join(", ")} again before retrying — an uploaded file is deleted once it has been used.`;

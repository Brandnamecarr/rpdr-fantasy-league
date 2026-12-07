// Doc: Every email column (User.email, League.owner/users, Roster.username, Notification.destination,
// Doc: *.submittedBy, LeagueJoinRequest.requester and the history tables) stores emails trimmed and UPPERCASE.
// Doc: Run any email through normalizeEmail before writing it or comparing it with a stored one.
// Doc: Args: email (string) - an email as a user or client sent it
// Doc: Returns: string - the email trimmed and uppercased
export const normalizeEmail = (email: string): string => email.trim().toUpperCase();

// Doc: Normalizes a list of emails and drops duplicates that differ only by case or whitespace.
// Doc: Args: emails (string[]) - emails as a user or client sent them
// Doc: Returns: string[] - normalized emails, first occurrence order kept
export const normalizeEmails = (emails: string[]): string[] => Array.from(new Set(emails.map(normalizeEmail)));

// Doc: Notification.source holds either a sender label (such as 'SERVER') or an email. Only emails are
// Doc: normalized, so labels keep the casing the notification center shows.
// Doc: Args: source (string) - the notification's sender
// Doc: Returns: string - the normalized email, or the label unchanged
export const normalizeNotificationSource = (source: string): string =>
    source.includes('@') ? normalizeEmail(source) : source;

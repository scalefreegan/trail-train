# Privacy

Trail Train is a personal training dashboard that runs on one person's own computer. There is no hosted service and no account with us.

That person, its owner, can invite a few others to use their copy. Invited people sign in with Google, reach it over the owner's private Tailscale network, and have their own data on the owner's computer. The sections below cover both cases.

## What it reads

- **Google Calendar** (read-only, `calendar.readonly`): events from the calendars you choose, for a window of roughly the past week and the next six weeks, so that training can be planned around your schedule.
- **Strava** and **Oura**, if you connect them: your activities and your sleep and recovery readings.
- **Google sign-in**, if you were invited to someone's Trail Train: your Google account ID and your verified email address, used to check that you are on the invite list. Nothing else from your Google account is kept.

## Where it goes

- Everything fetched is saved as files on the computer Trail Train runs on. For the owner, that is inside the project folder, with sign-in tokens in the owner's home folder.
- Nothing is sent to the authors of Trail Train, and nothing is sold or shared with third parties.
- If you run the optional coach, the data it needs is sent to Anthropic's Claude through your own Claude account, under the terms of that account.

## If you were invited to someone's Trail Train

- **It all lives on the owner's computer.** Your training data is in `~/.trail-train/users/<id>/root/` there. Your Strava, Oura and Google Calendar sign-in tokens are in `~/.trail-train/users/<id>/secrets/`, and the app's output log is in `~/.trail-train/logs/<id>.log`. These folders are readable only by the owner's account on that computer, but the owner can read them. It is their computer.
- **What sign-in keeps.** `~/.trail-train/users.json` holds your Google account ID, your email address and when your account was made. Signing in also creates a session. Your browser keeps a random cookie, and the computer stores only a one-way hash of it, which lapses after 30 days without use. The gate's own log names you by email address when your account is made, and when it turns you away after a removal. If you sign in without being invited, nothing about you is written down.
- **Signing out leaves this browser's copy.** The app keeps some things in your browser: your coach chat, drafts, race-day position and offline copies of your races. Signing out does not clear them, so you find them again when you sign back in. They are wiped when a different person signs in to that Trail Train on that browser. After any sign-in, the app shows nothing it kept until Trail Train has confirmed who signed in, however long that takes, so the next person never sees yours. Until that wipe, anyone using that browser profile can still read them with the browser's own tools. On a shared or borrowed computer, clear the site's data in the browser's settings after you sign out.
- **The AI coach runs on the owner's Claude account.** When you use the coach, chat, race intake or plan building, the data it needs is sent to Anthropic's Claude through the owner's Claude account, under the terms of that account. It counts toward a small daily allowance the owner sets.
- **Backups.** The owner's backups (`scripts/backup.mjs`) copy this folder, tokens included, to a private folder on the same computer. The last ten are kept.

## Google user data

Trail Train's use of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements. Calendar data is used only to show your schedule in the dashboard and to plan training around it. Sign-in data is used only to let you in.

## Removing access and data

- Revoke access at any time at <https://myaccount.google.com/permissions>. Strava and Oura access is revoked from their own account settings.
- Delete the saved data by deleting the project's data files and the token file in your home folder.
- If you were invited to someone's Trail Train, ask the owner to remove you. Taking you off the invite list locks you out at once and ends every session you have. Your folder stays on their computer until they delete it, so ask for that too. Copies in their backups last until those backups are pruned. Deleting the folder does not revoke what you granted Strava, Oura and Google, so revoke that yourself as above.

## Contact

Open an issue at <https://github.com/scalefreegan/trail-train/issues>.

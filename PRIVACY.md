# Privacy

Trail Train is a personal training dashboard that runs entirely on your own computer. There is no hosted service and no account with us.

## What it reads

- **Google Calendar** (read-only, `calendar.readonly`): events from the calendars you choose, for a window of roughly the past week and the next six weeks, so that training can be planned around your schedule.
- **Strava** and **Oura**, if you connect them: your activities and your sleep and recovery readings.

## Where it goes

- Everything fetched is saved as files on your own machine, inside the project folder. Sign-in tokens are saved in your home folder.
- Nothing is sent to the authors of Trail Train, and nothing is sold or shared with third parties.
- If you run the optional coach, the data it needs is sent to Anthropic's Claude through your own Claude account, under the terms of that account.

## Google user data

Trail Train's use of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements. Calendar data is used only to show your schedule in the dashboard and to plan training around it.

## Removing access and data

- Revoke access at any time at <https://myaccount.google.com/permissions>.
- Delete the saved data by deleting the project's data files and the token file in your home folder.

## Contact

Open an issue at <https://github.com/scalefreegan/trail-train/issues>.

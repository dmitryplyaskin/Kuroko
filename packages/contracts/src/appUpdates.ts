export type AppUpdateCheck =
  | { status: 'up_to_date' | 'no_release' }
  | { status: 'available'; version: string; notes: string; url: string };

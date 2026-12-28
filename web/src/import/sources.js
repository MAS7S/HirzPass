// The places that passwords can come from. Each one has a picture (app-<id>.svg) and a line that says how to get its file (import.from.<id>).

export const IMPORT_BROWSERS = [
  ['chrome', 'Google Chrome'], ['firefox', 'Mozilla Firefox'], ['safari', 'Safari'],
  ['edge', 'Microsoft Edge'], ['opera', 'Opera'], ['brave', 'Brave'],
];
export const IMPORT_MANAGERS = [
  ['lastpass', 'LastPass'], ['1password', '1Password'], ['dashlane', 'Dashlane'], ['keepass', 'KeePass'], ['keepassxc', 'KeePassXC'],
  ['keeper', 'Keeper'], ['bitwarden', 'Bitwarden'], ['protonpass', 'Proton Pass'], ['roboform', 'RoboForm'],
];

/** The table to fill in by hand. The reader knows these columns. */
export const CSV_TEMPLATE = 'title,url,username,password,notes,folder,totp\r\nExample,https://example.com,name@example.com,your-password,Delete this line,Personal,\r\n';

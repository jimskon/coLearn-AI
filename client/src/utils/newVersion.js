// What a page does when the server runs another version than the page.
//   opened: the page, or another page of the site, was opened just now, so
//           nothing has been typed yet and it can be reloaded without asking
//   tried:  it was already reloaded for this difference; reloading did not help
export function versionStep({ page, server, opened, tried }) {
  if (!page || !server || page === server || tried) return 'none';
  return opened ? 'reload' : 'offer';
}

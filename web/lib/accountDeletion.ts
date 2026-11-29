/**
 * why deleting your own account was refused, in the words the delete dialog shows: the
 * route answers them as the problem's `detail`, naming each site by its name.
 */

const andList = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/** `needs_successor`: sites the person owns that other people belong to. */
export const ACCOUNT_DELETE_SHARED = (siteNames: string[]) =>
  siteNames.length === 1
    ? `you own ${siteNames[0]}, which has other members. transfer its ownership first.`
    : `you own ${andList.format(siteNames)}, which have other members. transfer their ownership first.`;

/** under a `needs_successor` refusal the dialog says where to transfer, above a link to each site's members. */
export const ACCOUNT_DELETE_SHARED_HOW = (siteCount: number) =>
  `open ${siteCount === 1 ? 'its' : "each one's"} members, then choose transfer ownership... from the menu of the person who should own it.`;

/** `move_switching`: a site the person owns alone that a machine is moving into or out of. */
export const ACCOUNT_DELETE_MOVING = (direction: 'into' | 'out of', siteName: string) =>
  `a machine is moving ${direction} ${siteName} right now. try again once it has arrived, or end the move by removing the machine from the site it is leaving.`;

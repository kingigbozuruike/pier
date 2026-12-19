/**
 * The sentences the document-intake page relies on. They are pinned by a unit test because they are
 * the page's claims about what was read: the same banner cannot say Pier read the documents on a page
 * where nothing has been read.
 */
export const projectIntakeCopy = {
  bannerTitle: "Provisional, cited and unreviewed",
  readBanner: "Pier read the documents this project arrived with and proposes candidate packages. "
    + "Every value below quotes the line it came from. Missing values stay empty, documents that disagree "
    + "are flagged, and nothing here approves a specification, commits a quantity or authorises an inquiry.",
  unreadBanner: "Nothing has been read yet. Once documents are read, every value will quote the line it came "
    + "from, and nothing here approves a specification, commits a quantity or authorises an inquiry.",
  failedTitle: "The reading did not complete",
  failedBody: "The documents were kept and are still unread. Nothing was recorded from that attempt; use Read "
    + "documents below to try again, and the page will show the exact reason if it fails.",
} as const;

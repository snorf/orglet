---
created: 2026-11-21T00:00:00.000Z
title: Archive UI shows the typed admin username instead of the archive reader
area: ui
files:
  - packages/api/ui/index.html
  - packages/api/src/auth.ts
---

## Problem

Found in the Phase 17 browser check of the built-in page against an archive org. Neither point breaks
a Phase 17 success criterion (the mode indicator itself is correct), but both mislead a reader:

1. After sign-in the header shows the username that was typed (`admin@orglet.local`), while the
   session really is the synthetic archive reader (`ARCHIVE_READER`, "Archive Viewer",
   `archive.viewer@orglet.invalid`).
2. The login view still says "Sign in with an org user. In permissive mode any password works." and
   pre-fills `admin@orglet.local`, although in an archive org any username yields the reader session
   and no org user is read.

## Solution

Do it in Phase 20 (Record Browsing UI, archive banner), which already reworks this page:

- Show the identity the server returns (identity/userinfo of the session) in the header instead of
  the typed username.
- When `/orglet/status` reports `mode: "archive"`, replace the login hint with archive wording and
  drop the admin pre-fill (or skip the form entirely if Phase 20 decides readers need no login).

Live-org behaviour of the page must stay unchanged.

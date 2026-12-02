# Browser tests against staging

Unit tests and API scripts do not catch what a person sees: a dialog that cannot scroll, a button covered by a list, a session that stays signed in behind an error message, a reply that only breaks when it is streamed. These tests open the real staging site in Chrome and do what a person does.

## What they cover

`tests/staging-ui/` (one file per area): sign-in and the wrong-login mix-up, sign-in pause, Google message, password change, customer setup and Terms, address step, marketplace filters and date fields, Food Drops, Kitchen QR and wording, vendor onboarding (required documents), catalogue bulk actions, no AI credits anywhere, the filled agreement, Super Admin and Operations pages, vendor approval, commission after a reload, scrolling, She Agent in the chat window, footer links.

## Running them

1. Make throwaway accounts on the staging server (they are all named ZZUI and are removed afterwards):

   ```bash
   docker cp scripts/staging-ui/provision.mjs sheplates-web:/tmp/provision.mjs
   docker exec sheplates-web node /tmp/provision.mjs > creds.json          # customer, vendor, ops, admin, a pending vendor with a kitchen and two dishes
   docker exec sheplates-web node /tmp/provision.mjs more                  # fresh customer, fresh vendor, a vendor for the password test (merge its JSON into creds.json)
   docker exec sheplates-web node /tmp/provision.mjs tempitems <vendorId>  # three products to delete together
   docker exec sheplates-web node /tmp/provision.mjs drop <vendorId> <productId>   # a Food Drop that is open now
   docker exec sheplates-web node /tmp/provision.mjs recovery <email> team # a one-time password reset link
   ```

2. Run:

   ```bash
   STAGING_URL=https://staging.sheplates.com STAGING_CREDS=$PWD/creds.json RECOVERY_LINK="<link>" \
     npx playwright test -c playwright.staging.config.ts
   ```

   Run each file as a whole: the customer and vendor-onboarding files are one story in order.

3. The signing test that needs the emailed code runs on the server, because it reads the signing secret there: `scripts/staging-ui/sign-e2e.mjs` (see its header). `scripts/staging-ui/reset-pending.mjs` makes the pending vendor unsigned and unverified again for the next run. `scripts/staging-ui/agent-stream.mjs` replays She Agent conversations through the streamed path.

4. Clean up: `docker exec sheplates-web node /tmp/provision.mjs cleanup`.

Do not run these against the live site.

## Good to know

- The sign-in server limits how many sign-ins one address can make in a few minutes. A long run of tests can hit that; wait a few minutes and run the rest.
- Staging Food Drops open 6 PM to 10 PM India time. The `drop` mode opens one now so the test works at any hour.

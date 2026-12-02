# Self-hosting Sheplates on one VPS (Docker)

Two separate Docker projects on one server:

| Project | Folder on server | What it runs |
|---|---|---|
| `supabase` | `/opt/sheplates/supabase` | database, login (auth), file storage, realtime, API gateway |
| `sheplates-app` | `/opt/sheplates/app` | the web app (this repository) |

nginx on the server is the only public entry point. One domain serves both: the app on `/`, and the Supabase API on
`/auth/v1`, `/rest/v1`, `/storage/v1`, `/realtime/v1`. The Supabase dashboard (Studio) is never exposed publicly.

```
browser -> nginx :443 -+-> /auth|rest|storage|realtime/v1  -> 127.0.0.1:8000  (Supabase gateway)
                       +-> everything else                 -> 127.0.0.1:3000  (web app)
```

Secrets are generated or typed ON the server and never committed: `/opt/sheplates/supabase/.env`,
`/opt/sheplates/app.env`, `/opt/sheplates/migration.env` (all `chmod 600`).

## 1. One-time server preparation
Ubuntu 24.04, Docker, nginx, certbot, `ufw` allowing only 22, 80 and 443.

## 2. Start Supabase
```bash
cd /opt/sheplates && sh supabase-setup.sh -y --project-dir supabase     # official setup: clones the stack, generates every key
cd supabase
cp /opt/sheplates/app/deploy/selfhost/docker-compose.local-bind.yml .
sh run.sh config add local-bind                                          # keeps gateway + database off the public internet
cp /opt/sheplates/app/deploy/selfhost/docker-compose.auth-policy.yml .
sh run.sh config add auth-policy                                         # login service refuses passwords under 8 characters
nano .env     # SUPABASE_PUBLIC_URL, API_EXTERNAL_URL (=<public url>/auth/v1), SITE_URL, SMTP_* (SES SMTP), DISABLE_SIGNUP=false
sh run.sh start && sh run.sh status
```
Set `SUPABASE_PUBLIC_URL` and `SITE_URL` to the site address (`https://staging.sheplates.com` while rehearsing).
Email from the login service (password reset, invitations) needs working `SMTP_*` settings; use the SES SMTP credentials.

## 3. nginx and HTTPS
```bash
sed 's/__DOMAIN__/staging.sheplates.com/g' /opt/sheplates/app/deploy/selfhost/nginx.conf.template > /etc/nginx/sites-available/sheplates
ln -sf /etc/nginx/sites-available/sheplates /etc/nginx/sites-enabled/sheplates && rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx
certbot --nginx -d staging.sheplates.com        # DNS A record for the name must already point at this server
```

## 4. Rehearse the data migration (the live site is untouched)
Create `/opt/sheplates/migration.env` from `migration.env.example`, then:
```bash
cd /opt/sheplates/app/deploy/selfhost/migrate
./01-dump-cloud.sh                                  # read-only on the old project; prints the dump folder
./02-restore-selfhosted.sh /opt/sheplates/dump/<folder> [--reset]
./03-copy-storage.sh                                # every uploaded file, all buckets
./04-rewrite-file-links.sh                          # photo/video addresses in the database -> this site (needed before the old project is switched off)
```
After the three steps, apply the repository SQL the old project never received (each file is additive and safe to repeat; the staging copy
already has them): `supabase/V6_1_MOBILE_NUTRITION_FLOW.sql` (nutrition status columns the catalogue reads) and
`supabase/V9_28_FOOD_DROP_SAME_DAY_ORDERS.sql` (lets a Food Drop order be placed for today). Run them with
`docker exec -i supabase-db psql -U supabase_admin -d postgres < supabase/<file>.sql`.
Step 2 ends with a row-count comparison for every table, login users and bucket settings. It must print `OK`.
Step 3 prints old/new file counts per bucket. Step 4 prints how many rows it changed (144 in the rehearsal). Run all of them again at go-live, with the final address for step 4 (`./04-rewrite-file-links.sh https://app.sheplates.com`); `--reset` erases the self-hosted copy first.

## 5. Start the app
```bash
cp /opt/sheplates/app/deploy/selfhost/app.env.example /opt/sheplates/app.env && chmod 600 /opt/sheplates/app.env
# fill in: the two Supabase keys from /opt/sheplates/supabase/.env (ANON_KEY, SERVICE_ROLE_KEY) and the other secrets
/opt/sheplates/app/deploy/selfhost/deploy-app.sh
curl -fsS https://staging.sheplates.com/api/health
```

## 6. Go-live (planned window, about 30 minutes)
1. Stop writes on the old host (suspend the Render service) so nothing changes during the copy.
2. Run the three migration steps once more with `--reset`; confirm `OK` on the counts.
3. In `/opt/sheplates/app.env` and Supabase `.env`, switch the URLs from `staging.sheplates.com` to `app.sheplates.com`, then `sh run.sh recreate`
   in the Supabase folder and `deploy-app.sh` for the app (the address is compiled into the build).
4. Re-issue the nginx name and certificate for `app.sheplates.com`, then point the DNS A record at the server.
5. Test: sign in (customer, vendor, staff), place an order, upload a photo, open a signed PDF, a Food Drop claim, a Short.
6. Install the schedule: `crontab -e` with `deploy/hostinger/crontab.txt` (set the secrets and the `BASE` address) and `backup.sh` (nightly).
7. Keep the old Supabase project and Render service for at least a week as a fallback. Do not delete them yet.

Rollback during the window: point DNS back to Render and resume the service. The old database was only read, never changed.

## 7. Day-to-day
* Update the app: `cd /opt/sheplates/app && git pull && deploy/selfhost/deploy-app.sh`
* Update Supabase: follow `sh update.sh` in the Supabase folder (back up first).
* Logs: `docker logs --tail 100 sheplates-web`, `cd /opt/sheplates/supabase && sh run.sh logs auth`
* Studio (dashboard) from your computer: `ssh -L 8000:127.0.0.1:8000 root@<server>` then open http://localhost:8000
* Backups: `backup.sh` keeps 14 days under `/var/backups/sheplates`; also copy them off the server.

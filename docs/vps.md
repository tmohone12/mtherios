# Private libraries on an existing Linux VPS

Use your existing deployment panel and HTTPS routing. MythEngine has no remote server controls. The only update action is a read-only comparison against [tmohone12/mtherios](https://github.com/tmohone12/mtherios).

## Switch an existing library to master

Open **Settings → Software updates** and record the installed commit and the branch used for comparison. Check the source branch in your hosting panel separately. The panel chooses which code to build. The update check only compares commits.

1. Let active turns finish and back up the database and library volumes.
2. Edit the existing deployment. Keep the same Compose project name, volumes, credentials and hostname.
3. Select `master` as the source branch. Remove any old `MYTHENGINE_UPDATE_BRANCH` override or set it to `master`. Pass the commit being built as `MYTHENGINE_GIT_COMMIT`.
4. Rebuild and recreate the app service. A restart alone keeps the previous image. Startup applies pending database migrations.
5. Verify the installed commit against the deployment log and confirm the update check shows `master`. If your library appears empty, verify the project name and volume mounts before importing anything.

## Deploy one library

Choose the Git branch `master` in your panel. Point Docker Compose to [deploy/vps/compose.yaml](../deploy/vps/compose.yaml) in the checkout. Build from the repository root. Use a unique Compose project name for each person, e.g. `journal-iris`. A project owns a separate PostgreSQL database, Qdrant storage, data volume, account volume and server process. Give each project a different hostname, port and password. Use a trusted host operator and keep each project's volumes and environment private.

| Panel variable | Set it to |
| --- | --- |
| `ORIGIN` | Public HTTPS origin such as `https://iris.example.org`, without a path or trailing slash |
| `MYTHENGINE_PORT` | An unused loopback port for this library, e.g. `5174` |
| `DB_PASSWORD` | A unique random URL-safe secret, at least 32 characters. Keep it stable across redeploys. |
| `MYTHENGINE_GIT_COMMIT` | The 40-character commit SHA your panel is building. With a checkout use `git rev-parse HEAD`. |
| `MYTHENGINE_UPDATE_BRANCH` | Defaults to `master`. Set this to the branch you deploy. |
| `MYTHENGINE_GITHUB_TOKEN` | Optional server-side secret. For private GitHub reads use a fine-grained token for this repository with [Contents read access](https://docs.github.com/en/rest/commits/commits#get-a-commit). |

Provide secrets through the panel at runtime. Keep them out of Git, URLs, browser storage and build arguments. The app also accepts `MYTHENGINE_GITHUB_TOKEN_FILE` when the host mounts a secret file and passes that variable into the app container. A Git checkout credential on the host is separate from the running container.

With these variables set, the equivalent local Compose command in the checkout is

```sh
docker compose -p journal-iris -f deploy/vps/compose.yaml up -d --build --wait
```

Route the chosen hostname to `127.0.0.1:5174` on the host or the assigned port. Preserve the original Host and Origin headers. Allow streaming responses and sufficiently long timeouts for story turns. The host terminates HTTPS. Only the app port binds on loopback. Database and vector service ports stay inside Compose. The app runs migrations on startup. Back up the database and persistent volumes before updating.

## First visit

1. In the panel's **app container** console, use `cat /home/node/.mythengine-access/invite`. Share the complete one-time link privately with that library's owner. The secret follows the `#` in the URL. The link lasts 24 hours. Restart an unclaimed library to replace an expired invitation.
2. The owner follows the link, sets their password and signs in. Once claimed, the invitation is removed. Sessions expire after seven days and are cleared on a server restart.
3. In **Settings → Models**, the owner can choose their narrator. No narrator is selected by this deployment.
4. In **Settings → Image generation**, connect a personal Dreamina account, open the Dreamina sign-in link and authorize the connection. Return to the journal to see the connected account. Each project's CLI uses its own home volume. Signing in on a Windows computer does not sign in a VPS user.
5. Open a passage, character or location and edit the illustration prompt. **Get price** asks Dreamina for a quote. Review the credits before choosing **Approve & generate**. A changed price or account requires review. For an interrupted submission, check that picture's status first. Existing art stays available after disconnect.

## Updates and recovery

**Settings → Software updates** lists the installed commit, selected branch, latest GitHub commit, last check and a link to the changes. While the journal is open, it checks periodically. A manual check reuses results for 30 seconds. If the repository is private and access fails, check the read permission and branch. If the installed revision is unknown, provide `MYTHENGINE_GIT_COMMIT` at build time. A different or diverged build needs review.

To install an update, review the GitHub changes and redeploy the chosen revision with the same project name, hostname, database password and volumes. Reload the journal afterwards. The check never pulls, installs, restarts or changes your VPS.

Keep backups of all four volumes together and protect the account volume as a credential. A separate hostname and stack are required for another private library. The Windows desktop launcher is a single-user local mode and should remain on loopback.

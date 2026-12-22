# Changelog

## 2026.12.22
### New
- Container cards and widget rows show quick action buttons you can choose. (#41, #61)
- Container web links can open through Tailscale, with new routing settings. (#67, #71)
- Schedules of a removed container are switched off or deleted, with a review popup. (#62, #63)

### Improved
- Compose stacks are checked first, and errors come with a plain explanation. (#66)

### Fixed
- Updates now work for containers sharing another container's network, or on several networks. (#43, #45, #46, #49, #53, #56)
- Private images now pull and check for updates using your saved registry login. (#69, #70)

### Internal
- Internal fixes and performance improvements.

## 2026.12.22-dev1
### New
- Stack actions now check the stack first and explain errors in plain words. (#66)

## 2026.12.21-dev4
### Fixed
- Tailscale WebUI links no longer disappear for connected containers on older Tailscale versions. (#67, #71)

## 2026.12.21-dev3
### New
- Container cards and dashboard widget rows show quick action buttons for your most-used actions. (#41, #61)
- A picker lets you choose which quick actions appear, or keep automatic ranking. (#41, #61)
- The dashboard widget asks for confirmation before stopping or restarting a container. (#41, #61)

### Improved
- Unavailable quick actions stay in place greyed out, with the reason in a tooltip. (#41, #61)

### Fixed
- Cards no longer overflow on narrow screens or squeeze the Pull Update button. (#41, #61)

## 2026.12.21-dev2
### Fixed
- Updating and checking private images now uses your saved registry login instead of failing. (#69, #70)

## 2026.12.21-dev1
### New
- Container WebUI links can open through Tailscale, with a setting to choose the preferred host. (#67)

## 2026.12.19-dev2
### Fixed
- Compose stacks no longer pick up wrong port or folder values when pulling or starting. (#65)

## 2026.12.19-dev1
### New
- Removing a container offers to disable or delete its schedules too. (#62, #63)
- Schedules for a missing container switch off automatically after a short while. (#62, #63)
- A new setting turns schedules back on when their container returns. (#62, #63)
- A Details popup lists orphaned schedules by container, with disable and delete actions. (#62, #63)
- Schedules switch off after three failed runs in a row. (#62, #63)

### Improved
- Schedule notices from the same moment are combined and no longer overwrite each other. (#62, #63)

## 2026.12.13
### New
- Updating a container now also rebuilds containers that share its network. (#49, #53, #56)

### Improved
- Image pulls wait and retry after a registry rate limit, showing the wait. (#44, #50)
- The details pane lists every volume and links only share folders. (#42, #54, #55)

### Fixed
- Force Update works for containers that use another container's network. (#43, #45)
- Updates keep your settings, every network and each MAC address. (#46, #47)
- Updates no longer fail on slow starts, and a stuck rollback is reported. (#57, #59)

### Internal
- Internal fixes and performance improvements.

## 2026.12.13-dev2
### Fixed
- Updates no longer fail when a container is slow to start. (#57, #59)
- A failed update now says when the original container is left under a temporary name. (#57, #59)

### Internal
- Internal fixes and performance improvements.

## 2026.12.12-dev1
### Improved
- When an update has to refuse rebuilding a Compose container that joins another container, the message now says exactly what is wrong with the parent and how to fix it, such as running docker compose up -d for the stack. (#56)

### Fixed
- Updating a container whose parent was recreated outside the plugin now asks the stack's Compose files which container it joins, instead of guessing and possibly moving it off its VPN container. (#49, #53, #56)
- Batch updates now wait for a parent container to finish rebuilding before updating containers that share its network, IPC or PID, so they no longer fail on outdated container ids. (#53, #56)

## 2026.12.06-dev3
### New
- Updating a container now also rebuilds the containers that share its network, IPC or PID namespace, so they join the new container instead of being left stopped. (#43, #49, #53)

### Fixed
- Updating a container that joins another container's network no longer fails at start and leaves it exited after the parent was updated. (#43, #49, #53)
- Batch updates no longer refuse a container whose ID changed because an earlier step in the same batch rebuilt it. (#53)

## 2026.12.06-dev2
### Fixed
- The volume list in container details now links only share mounts, showing other sources like the Docker socket or named volumes as plain text and tmpfs mounts by their type. (#42, #55)

## 2026.12.06-dev1
### Fixed
- The container details pane now lists every volume mount instead of only the first two. (#42, #54)

## 2026.12.05-dev4
### Fixed
- Updating a container no longer fails for images that have neither a command nor an entrypoint. (#52)
- Updates no longer abort with a "remove it by hand" error when cleaning up after a slow Docker removal. (#52)
- Leftover temporary probe containers from updates are cleaned up automatically and no longer appear in container lists. (#52)

## 2026.12.05-dev3
### Fixed
- The pull progress window now shows the registry rate-limit wait notice instead of looking frozen while a pull waits to retry. (#50)
- Image pulls no longer announce an extra one-second retry wait and sleep longer than needed when a rate-limit wait ends. (#50)

## 2026.12.05-dev2
### Fixed
- Updating a container now keeps only the settings you set, so the new image's defaults (environment, command, entrypoint, healthcheck, labels) are no longer overridden by the old image's. (#47)
- Updating a container keeps the MAC address on every network, including secondary networks and stopped containers, so router DHCP reservations no longer break. (#47)
- Updating a container keeps your custom hostname and the data in its anonymous volumes, and drops volumes the new image no longer declares. (#47)

### Internal
- Internal fixes and performance improvements.

## 2026.11.23-dev1
### Fixed
- Updating a container that is connected to two or more networks no longer fails; the container is recreated with all its networks attached. (#46)
- Containers that use GPU device requests are recreated correctly during an update. (#46)

## 2026.11.22-dev2
### Improved
- Image updates now wait and retry automatically when a registry rate-limits pulls, instead of failing right away. (#44)

## 2026.11.22-dev1
### Fixed
- Force Update no longer fails for containers that share another container's network. (#43, #45)
## 2026.11.22
### New
- Stacks can be removed from the plugin with a new Remove Stack item in the stack menu, with a confirm dialog that says what goes and what stays and an optional box to delete the plugin's own copy of the files. (#25, #28)
- A new Settings option chooses whether a container's memory percentage is a share of its limit or of the host, shown on the card, details, list row and dashboard widget. (#29, #34)

### Improved
- Importing Compose Manager stacks now adopts them where they are instead of copying files, and earlier imported copies are merged back into one stack. (#25, #28)
- The stacks pane groups Compose Manager stacks together under their own sub-header with a count. (#25, #28)
- The Compose setup banners explain why stacks are read-only while Compose Manager is installed and how to migrate. (#25, #28)
- Folder totals for memory now show a tooltip explaining what they measure. (#29, #34)

### Fixed
- Compose installed from the setup banner now stays installed after a reboot, unless you turned automatic reinstall off in Settings. (#26, #30)
- At boot, the Compose reinstall retries the download several times and sends an Unraid notification only if every try fails. (#26, #30)
- The banner shows a warning when Compose installs but its flash copy or the reinstall setting cannot be saved. (#26, #30)
- After a plugin update, the Unraid API reloads so the new backend is used without a reboot. (#30)
- Unraid's Docker tab no longer keeps showing "update ready" after the plugin updates and recreates a container. (#23, #24, #36)
- Update checks no longer report a pulled image as out of date when it has several local digests. (#32, #33, #36)
- The Folders tab and dashboard widget follow the Unraid theme when it switches without a page reload, such as a day/night toggle. (#27, #35, #36)
- The dashboard tile no longer shows white rows under a dark color scheme. (#27, #35)
- The Update tag link in the widget now keeps its warning color. (#35)
- Folder headers can now be expanded and collapsed with the keyboard and are announced correctly by screen readers. (#31, #36)
- A container memory limit set above host memory is now shown as a limit instead of "no limit". (#29, #36)
- Kebab menus and their submenus on rows near the bottom of the window now open on screen. (#25, #28, #38)
- A failed stack action now names the right action on the folder header instead of always saying Stop All. (#25, #28)

### Internal
- Internal fixes and performance improvements.

## 2026.11.20-dev2
### New
- A Remove Stack item in the stack menu removes a stack from the plugin after a confirm dialog, and can also delete the plugin's own copy of the files. (#25, #28)
- The stacks pane lists Compose Manager stacks together under their own "Compose Manager" sub-header with a count. (#25, #28)

### Improved
- Importing Compose Manager stacks now adopts them where they are instead of copying files, and stacks copied by an earlier import are merged back with their schedules, versions and folder. (#25, #28)
- The Compose banners now explain why stacks are read-only while Compose Manager is installed and how to migrate with Import Stacks. (#25, #28)
- At boot, the Compose download is retried several times and an Unraid notification is sent only if every try fails. (#26, #30)
- After a plugin update that changes the backend, the Unraid API is reloaded so the new code is used right away. (#30)

### Fixed
- Compose installed from the setup banner is no longer lost after a reboot, unless you turned automatic reinstall off in Settings. (#26, #30)
- The banner install warns when the flash copy or the reinstall setting cannot be saved, instead of failing although Compose works. (#26, #30)
- Menus and submenus on rows near the bottom of the browser window no longer open off screen. (#25, #28, #38)
- A failed stack action now names the right action on the folder header's failure line. (#25, #28)

### Internal
- Internal fixes and performance improvements.

## 2026.11.19-dev7
### Improved
- At boot, the Compose reinstall retries the download several times and sends one Unraid notification only if every try fails, so stack autostart still runs after a slow network start. (#26, #30)
- After a plugin update that changes the backend, the Unraid API is reloaded once so the new plugin code takes effect without a reboot. (#30)

### Fixed
- Compose installed from the setup banner now stays installed after a reboot, unless you turned off auto-reinstall in Settings, and the banner says what the install did. (#26, #30)
- The setup banner shows a warning when Compose installs but the flash copy or the reinstall-after-reboot setting cannot be saved, instead of reporting a failure. (#26, #30)

### Internal
- Internal fixes and performance improvements.

## 2026.11.19-dev6
### Fixed
- Container memory stats now show a container limit set above host memory as a real limit, with the limit in the tooltip. (#29, #36)
- Folder memory totals no longer call the figure host memory when the host memory is unknown. (#29, #36)
- After a pull, the update status compares the pulled image with the registry instead of always saying up to date. (#32, #36)
- Unraid's update status flags are no longer marked as current when no container uses the image tag. (#23, #36)
- Writing Unraid's update status files no longer drops entries that Unraid or the other backend changed at the same time. (#23, #36)
- Unraid's update status files are now written in the same format Unraid itself uses. (#23, #36)
- The folder chevron is now a real expand/collapse button that works with the keyboard and screen readers and reports the shown state. (#31, #36)
- The theme is sent to the embedded page again if an earlier send was lost. (#27, #36)

### Internal
- Internal fixes and performance improvements.

## 2026.11.19-dev5
### New
- A new Settings page option chooses whether container memory percentages are a share of the container's limit or of the host, with labels and tooltips on cards, details, list rows and the dashboard widget. (#29, #34)

### Improved
- Links such as the Update tag, release notes link and security findings docs link now show their intended colors, so the Update tag keeps its warning color. (#35)

### Fixed
- The dashboard widget and Folders tab now follow the Unraid theme when it changes without a page reload, such as a day/night toggle. (#27, #35)
- The dashboard tile no longer shows white rows with light text under a dark color scheme. (#27, #35)

## 2026.11.19-dev3
### Fixed
- After pulling an image, the update check now records the matching image digest, so containers no longer show the wrong update status. (#32, #33)

## 2026.11.19-dev2
### Fixed
- Update checks no longer report a container as outdated when its image matches the registry under any of its local digests. (#32, #33)

## 2026.11.19-dev1
### Fixed
- Folder headers can now be reached and collapsed with the keyboard, and screen readers announce them properly. (#31)

## 2026.11.07-dev1
### Fixed
- After the plugin updates and recreates a container, Unraid's Docker tab no longer keeps showing "update ready" for that image. (#23, #24)

## 2026.10.25-dev2
### Fixed
- A container dragged to another folder no longer shows up in both folders until the page is reloaded.
- Reordering containers within a folder no longer makes the card snap back while the new order saves.
## 2026.10.25-2
### Fixed
- A container dragged to another folder no longer shows in both folders until the page is reloaded.
- Reordering containers within a folder no longer makes the card snap back while the new order saves.

## 2026.10.25
### New
- A stacks button on the Folders page toolbar opens a pane of compose stacks; picking a stack shows only its folders and containers, and each row offers the stack's actions.
- The compose stacks pane slides in and out, and the folders column slides with it.
- Stack Down and Recompose now open a confirm dialog explaining what is kept and lost, with a "Don't ask again" box and a toggle for each under Settings > Docker Folders > Docker Compose.
- Containers that crashed are marked "Crashed" on cards, list rows and the dashboard widget, folders show a crashed count, and "Hide stopped" keeps them in view.
- Containers killed for running out of memory show as "Crashed (out of memory)".
- Running containers are checked once a minute: a dead process shows as crashed, unreachable ports show a warning line, and an Unraid notification is sent when a container crashes or goes unreachable.
- Expanding a stopped container shows its last 200 log lines so you can see why it stopped.

### Improved
- The folder header's Stack Down button is now labelled "Stack Down (delete containers)" with a trash icon.
- The details panel hides Block I/O, Net I/O, PIDs and Uptime for a stopped container.
- While a stack is stopping or going down, its other compose actions are disabled everywhere.

### Fixed
- A failed start, stop or remove now shows Docker's own reason on the card, list row and dashboard widget.
- A failed Stack Down or Stop All from a folder now shows its error instead of silently stopping the spinner.
- Folders can be collapsed again while a search filter is active.
- A container dragged into a folder now stays where it was dropped, and leaves its old stack's service preview.
- The "Also delete the image" box in the container Remove dialog now shows on Unraid.
- A failed folder assignment during compose sync no longer marks the container as assigned.

### Internal
- Internal fixes and performance improvements.

## 2026.10.25-dev1
### Improved
- The folders column now slides smoothly when the stacks pane opens or closes, unless reduced motion is turned on.

### Fixed
- A container dropped into a manually ordered folder now stays where it was dropped instead of jumping to the end.
- A stack folder's preview of stopped services no longer lists services whose container was moved to another folder.

## 2026.10.24-dev4
### New
- Expanding a stopped container now shows its last 200 log lines on the card, so you can see why it stopped.

### Improved
- The Compose stacks pane now slides in and out smoothly, with the animation turned off when reduced motion is preferred.
- The container details panel hides Block I/O, Net I/O, PIDs and Uptime for a stopped container.

## 2026.10.24-dev3
### New
- Containers that crash on their own are now marked as crashed on the card and list row, with the exit code on hover, a crashed count on the folder header, and a Crashed tag and counts in the dashboard widget.
- Containers killed for running out of memory show as "Crashed (out of memory)" and count as crashed.
- A once-a-minute check catches containers Docker still lists as running after their process has exited, and warns on the card, list row and widget when a published port stops listening or a host port is not published.
- An Unraid notification is sent when a container crashes, is killed for memory or becomes unreachable, without repeating for restart loops or flapping ports.
- Stack Down and Recompose now open a confirm dialog explaining what is kept and what is lost, with a "Don't ask again" box and toggles for each under Settings > Docker Folders > Docker Compose.

### Improved
- "Hide stopped" keeps crashed containers visible on the Folders page and in the widget.
- The folder header's Stack Down button now reads "Stack Down (delete containers)" with a trash icon.
- While a stack stop or Stack Down runs, all other compose actions on that stack are disabled in the folder header, folder menu and stacks pane.

### Fixed
- A failed container start, stop or remove now shows Docker's own reason on the card, list row and dashboard widget instead of silently stopping the spinner.
- A failed Stack Down or Stop All from the folder header or menu now shows the error until dismissed.
- Folders can be collapsed again while a search or stack filter is active.
- The "Also delete the image" checkbox in the container Remove dialog now appears on Unraid.

## 2026.10.24-dev2
### New
- Filter the Folders page by compose stack

### Fixed
- Stop rewriting unchanged stack rows on every sync

### Internal
- Internal fixes and performance improvements.

## 2026.10.24
### Fixed
- Stop rewriting unchanged stack rows on every sync
- Stop recreating empty stack folders (#21)
- Apply a pulled update without pulling again (#20)
- Check moved-tag containers under their tag in GraphQL mode (#20)
- Recreate after a pull instead of offering a restart (#20)

### Internal
- Internal fixes and performance improvements.

## 2026.10.24-dev1
### Fixed
- Compose sync no longer recreates an empty stack folder after you move the stack's containers elsewhere or delete the folder. (#21)

## 2026.10.22-dev1
### New
- Container cards show Not Applied when a pulled image was never applied, and Apply Update in the card menu recreates the container on it. (#20)

### Fixed
- The "Pull + offer recreate" option (formerly "Pull + offer restart") now offers a Recreate button in the pull and batch pull windows once the pull finishes, instead of doing nothing on Unraid. (#20)
- Apply Update and Recreate use the image already pulled instead of pulling again, so locally built images can be applied and the build you chose is the one used. (#20)
- Containers created outside Unraid are updated, force-updated and checked for updates under their image tag after an earlier pull, instead of failing or never showing the next update. (#20)
- A container that a pull fails to recreate is reported as an error instead of showing Pull complete. (#20)

## 2026.10.19
### New
- A new memory calculation setting under Settings > Docker Folders > Display switches container memory usage between the Docker CLI method (the default) and the raw cgroup number. (#19)

### Fixed
- Container memory usage now matches `docker stats` instead of reading higher because page cache was counted. (#19)
- Unfoldered containers keep their place in the list when they start or stop instead of jumping around.
- Stats polling no longer reads the memory setting from the flash drive on every update. (#19)

### Internal
- Internal fixes and performance improvements.

## 2026.10.18-dev4
### Fixed
- Containers outside folders no longer reshuffle after loading, because every part of the plugin now sorts their names the same way.
- Loading the container list at the same time from several places no longer fails while the starting order for unfoldered containers is saved.

## 2026.10.18-dev3
### Fixed
- Containers outside any folder now keep their place in the list instead of jumping around when they start or stop.

## 2026.10.18-dev2
### New
- A new memory calculation setting under Settings > Docker Folders > Display lets you switch container memory usage back to the raw cgroup number. (#19)

### Fixed
- Container memory usage now matches what docker stats shows instead of reading higher because page cache was counted. (#19)

### Internal
- Internal fixes and performance improvements.

## 2026.10.11
### New
- A new GraphQL backend, marked unstable, can be chosen in the Backend section of the settings page as an alternative to PHP.
- The GraphQL backend installs only when you choose it, shows a warning with manual restore steps you must copy first, and switches back to PHP on its own when it stops answering.
- The GraphQL backend can only be installed on tested Unraid API versions, and the server returns to PHP mode when the API moves outside that range.
- A new setting can reinstall Docker Compose after a reboot from a copy kept on the flash drive, so stack autostart keeps working. (#18)
- Schedules have a new Update action that pulls a newer image for a container and recreates it.
- Backup schedules have a Postgres backup mode that dumps the databases you pick to their own archive each, without stopping the container.
- The backup form suggests folder paths as you type, can pause or stop the container during a backup, and keeps database sidecar files with the database.
- The schedule list warns when the schedule runner stops, and the server repairs its cron entry on its own.
- The folded Docker Folders dashboard tile shows the running count and CPU and RAM bars on one line.
- The dashboard widget shows an All running total as CPU and memory arc gauges.
- A new Stats refresh interval setting sets how often stats update in GraphQL mode.

### Improved
- The Folders page and dashboard widget show placeholder rows with a shimmer during the first load.
- A collapsed folder's memory is now shown as the sum of its containers against host memory, instead of an average.
- Plugin updates and boots no longer reinstall the GraphQL backend or restart the Unraid API when nothing changed.
- Settings boxes no longer have a green accent bar.
- Compose stack up, down, stop and pull now get up to 600 seconds before timing out.

### Fixed
- A collapsed folder's CPU is shown as the sum of its containers again, instead of a tiny share of the host.
- Live updates reach other tabs and the dashboard tile right away instead of after up to 30 seconds.
- Log lines show Docker's timestamps in the server's time zone, so they no longer look out of order.
- Volumes and ports in the container details keep the same order across refreshes.
- A failed image pull is reported as failed instead of marking the image up to date and recreating on the old image.
- Pulls work for images with a registry port or a digest, and containers without labels recreate after a pull.
- The update modal keeps its release-notes link after a pull, and links in release-note summaries no longer vanish.
- A manual update check no longer freezes the rest of the Unraid web interface.
- Backup retention no longer deletes another target's archives or good backups after a failed run, and backup lists show only the target's own archives.
- A stack backup that archived nothing, or a container that failed to restart after a backup, is now reported as a failure.
- Deleting a backup can only remove an archive the plugin wrote.
- A schedule no longer runs twice when Run now is clicked while it is already running.
- Scheduled runs that cannot start now send a failure notice instead of stopping silently.
- The container list shows Docker's error instead of an empty list when Docker fails.
- Port conflict detection now counts randomly assigned host ports.
- Adopting a container writes its image tag into the template instead of a digest.
- Stacks known only by their folder now list their services, and stacks with a dot in their name export again.
- Importing from compose.manager skips stacks the plugin cannot manage and no longer deletes files it did not create.
- Compose commands no longer hang without limit or spin at full CPU.
- Picking a folder in the path suggestions now lists that folder.

### Internal
- Internal fixes and performance improvements.

## 2026.10.11-dev4
### Fixed
- A collapsed folder now shows its CPU as the sum of its containers, so one container using a full core no longer shows as about 1% on large hosts.
- Copying the restore steps in the GraphQL warning dialog in Settings no longer closes the dialog, so the install button can be reached.

## 2026.10.11-dev3
### Fixed
- The option to reinstall Docker Compose after a reboot now works fully: the settings page shows the server's error when the copy to flash fails instead of always saying "Saved", and the flash copy is removed when the option is off or the plugin is uninstalled (#18).

### Internal
- Internal fixes and performance improvements.

## 2026.10.11-dev2
### New
- A new setting can reinstall Docker Compose automatically after a reboot, keeping a verified copy on the flash drive so compose stacks can autostart again (#18).

## 2026.10.11-dev1
### Improved
- The settings page no longer shows a green accent bar on each settings box.
- The GraphQL backend only runs on tested Unraid API versions, and the settings page refuses to switch to it on an untested version.
- A server using the GraphQL backend switches back to the PHP backend on its own when an Unraid API update moves it outside the tested versions.

### Fixed
- The GraphQL backend now installs on Unraid 7.3.3 and 7.4.0-rc1, and a failed install is reported instead of passing silently.

### Internal
- Internal fixes and performance improvements.

## 2026.10.04
### New
- Before you switch to the GraphQL backend, the settings page asks you to copy the manual restore steps. The install button stays off until you copy them.

### Improved
- The Backend section on the settings page no longer has a green accent bar.

## 2026.09.29
### Improved
- A Postgres backup schedule writes a separate archive for each database.

## 2026.09.28
### New
- Backup schedules have a Postgres mode. It runs `pg_dump` inside the container and, by default, uses the container's own Postgres user and password.
- Schedules have an Update action. It checks the image and recreates the container. If the registry has a newer build, it pulls that build first.

### Improved
- Scheduled and "Run now" updates run in the background, so a long pull does not hold up other schedules.

### Internal
- Internal fixes and performance improvements.

## 2026.09.24
### New
- If you choose the GraphQL backend on the settings page, it installs. Otherwise it does not. If it stops answering, the plugin switches back to the PHP backend and sends a notification.

### Fixed
- Removing the GraphQL backend restarts the Unraid API once, so the API does not keep the removed backend loaded.
- A GraphQL backend install that hangs now times out instead of waiting forever.

### Internal
- Internal fixes and performance improvements.

## 2026.09.23
### New
- You can choose an optional GraphQL backend on the settings page. It runs inside the Unraid API and is marked unstable.
- The folded dashboard tile shows the running count, CPU and RAM on one line.
- The dashboard tile shows the CPU and memory of all running containers as two gauges.
- Placeholders show while the page loads for the first time.

### Improved
- Folder and total stats are measured against the whole server.

### Fixed
- Container logs show Docker's timestamps in the server's time zone.
- Volumes and ports keep the same order across refreshes.
- Port conflict detection counts random host ports.
- The container list reports a Docker error instead of showing an empty list.
- Live updates reach other open tabs again, including folder changes.
- A schedule runs at most once at a time.
- Image updates report every failed pull, handle image names with a registry port or a digest, and recreate containers that have no labels. The release notes link stays after a pull.
- A manual update check no longer blocks the rest of the page while it runs.
- Adopting a container writes the image tag, not a digest, into its template.
- Compose stack commands get 600 seconds before they time out, and a finished command no longer keeps the server busy.
- If a Compose import rolls back, your files stay.
- Stacks whose names contain a dot export again.
- A stack with no compose file set lists its services.
- Stack backups report the archive they actually wrote.
- If a stack backup archives nothing, it fails. If it fails, it removes its partial archive.
- Backups list, prune and delete only the archives the plugin wrote for that container or stack.

### Internal
- Internal fixes and performance improvements.

## 2026.09.20
### New
- A security advisor flags risky container settings, warns about shared folders, and links to the image page. Its findings panel can collapse.
- You can open a container's compose file from its Edit menu.
- Backup schedules suggest paths, can pause or stop the container while they run, and show whether the schedule runner is alive.

### Fixed
- If another package has a similar name, the plugin still installs (#16).
- The schedule runner finds its crontab entry. If the entry is missing, the runner adds it again.
- The security advisor compares a container's user with the image's own user, which removes false warnings.

### Internal
- Internal fixes and performance improvements.

## 2026.09.19
### New
- The dashboard tile shows CPU, memory and status tags.
- The container and folder menus group their items into submenus. A disabled item shows an info icon that says why.
- A failed automatic schedule run sends an Unraid notification.

### Improved
- The plugin replaces the Docker Containers section by default. You can turn this off on the settings page.
- Autostart has its own submenu, Edit Stack moved into the Actions submenu, and folder submenus are in alphabetical order.
- A collapsed folder shows CPU and memory the same way a container row does.
- On the dashboard tile, the folder color spans the header row and every row keeps its WebUI icon column.

### Fixed
- A container you untick stays out of the folder.
- The page scrolls while you drag a container near its edge.
- A collapsed folder stays collapsed after a refresh.
- A dragged container leaves its old folder at once.
- Schedule times with steps such as "5/15" start at the first number, and every cron field gets a description.
- Plugin pages load the new files after an update instead of cached ones.

### Internal
- Internal fixes and performance improvements.

## 2026.09.18
### Fixed
- Schedules allow the Resume action, keep a custom cron expression, and no longer clip their dialogs (#7).

## 2026.09.13
### New
- A Docker Folders tile on the Unraid dashboard, with its own settings panel.
- Automatic sorting of folders and their contents, with a "Sort folders too" option (#9).
- Force Update in the container menu (#11).
- A Resume action for schedules. Start also resumes a paused container (#7).
- The search field shows the container and folder counts.

### Improved
- The settings page groups settings by what they affect.

### Fixed
- You can resume a paused container from its card (#7).
- Schedule times use the server's time zone (#7).
- The manual order of containers outside folders is kept (#12).
- The toolbar sort also sorts folder contents.
- Removed containers no longer count as hidden.
- The dashboard tile shows the page instead of its source code.

### Internal
- Internal fixes and performance improvements.

## 2026.09.12
### New
- Move a container to a folder from its menu.
- Card view has an inline log panel.

### Improved
- The update notification names the containers.
- "Stack Details" is now "Edit Stack".

### Internal
- Internal fixes and performance improvements.

## 2026.08.22
### New
- Adopt containers created on the command line into Unraid's container manager, from the container card.

### Fixed
- An open menu stays inside the page and is no longer cut off.
- Adopted container values are escaped before they reach Unraid's shell.

### Internal
- Internal fixes and performance improvements.

## 2026.08.19
### Fixed
- Saving a folder changes only the containers you added or removed.

## 2026.08.17
### New
- A "Buy me a coffee" Ko-fi link on the settings page.

### Improved
- The plugin is now called "Docker Folders", and its page addresses are shorter.
- The create buttons are one "+" menu, and the search field is wider.
- One update button, and you can check for updates again inside the update dialog.

## 2026.08.16
### Improved
- Image Updates settings are no longer marked beta.

### Fixed
- The update check controls show before the settings finish loading.
- Compose buttons no longer flicker while the page checks whether Compose is available.
- Every file path that a user can influence is checked before use.

### Internal
- Internal fixes and performance improvements.

## 2026.08.10
The update confirm modal now shows the release notes for each image.

## 2026.07.26
Reworked the container card. The status dot became a halo around the container
icon, the expanded card was restructured, and its click target is now wider.
Added batch image updates: you can review the affected containers before the
pull and update several at once. A container's schedules now appear in its
expanded card. Fixed log reading for TTY containers.

## 2026.07.25
Fixed the schedules modal.

## 2026.07.18
Added a design system (`DESIGN.md`) and moved the UI onto theme tokens. Folders
gained a tint that shows their expanded state, replacing the left-border accent.
Added settings to hide the legacy Docker containers and buttons, and added
update checks that target one container or one compose stack. Releases now run
from GitHub Actions.

## 2026.07.10
Maintenance release.

## 2026.06.06
Fixed cron registration. The plugin now writes to its own config directory.

## 2026.05.30
Added port conflict detection. A stopped container whose ports are already bound
shows a badge, and the expanded card lists the containers it conflicts with.

## 2026.04.22
Fixed update-check cron registration. The Update badge now links to the release
notes for that image.

## 2026.04.12
Added scheduling and backups. You can run container and stack actions on a cron
schedule, and back up container data on the same schedule.

## 2026.04.11
Overhauled the compose editor: a logs tab, a recompose flow, YAML highlighting,
and a save lock. Added compose file version history with rollback. Container
stats now read from cgroups and cache their slow data, which cut load time.

## 2026.04.07
Modals now render in the parent window, so the iframe no longer clips them.
Fixed the compose import banner for users without the compose.manager plugin.

## 2026.03.21
Added a Create Stack button and a per-container autostart toggle. Fixed
autostart so it reads and writes Unraid's flat file rather than only the XML
template. Extracted icons into reusable components and fixed folder counts,
cleanup of deleted containers, and several modal styling problems.

## 2026.03.15
Added Docker Compose management. Fixed a set of iframe problems: modal
clipping, scroll feedback between the modal and the parent page, and z-index.

## 2026.03.06
Maintenance release.

## 2026.02.28
Mobile overhaul. The layout is responsive, container actions move into the kebab
menu on small screens, and list view gained an inline logs panel. Fixed a 502
error on the Console and Logs actions.

## 2026.02.27
Fixed image update accuracy. Update badges no longer go stale after a check
finds nothing, SHA image references resolve to tags when a container is
recreated, and pulling an image no longer causes a false update report.

## 2026.02.25
Containers can now be recreated automatically after a pull. Fixed update checks
that stopped after the first container, and fixed the folder collapse animation
leaving the iframe at the wrong height. Added the first PHP tests.

## 2026.02.24
Hardened the API: authentication is enforced on every endpoint, input is
validated, and CSRF works for PUT and DELETE. Rewrote the settings page with a
dark theme and grouped sections. Added image update checking with cron
scheduling, batch pulls, folder badges, and an exclude list.

## 2026.02.23
Moved the app into an iframe to isolate it from Unraid's global CSS, and passed
Unraid's theme variables in so dark mode works. Unified the kebab menu into one
component, added a card/list view toggle, and fixed drag-and-drop duplication.

## 2026.02.15
The largest release. Added container search, live resource stats, image update
checking with pull progress, and a mobile-responsive layout. Compose containers
group into folders automatically. Expanded cards gained command, health, labels,
and volume details. Folder associations now survive a container being recreated.
The changelog itself became generated from git history.

## 2026.02.14
First working plugin. Set up the Vue 3 frontend, the PHP backend and its API,
the SQLite schema and migrations, and the build system that packages the plugin
and creates the GitHub release. Folder management landed here. Switched from PDO
to SQLite3, which Unraid supports.

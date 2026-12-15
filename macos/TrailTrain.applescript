-- Trail Train launcher: a stay-open Dock app wrapping the trail-train dev server.
--
-- Why this shape: the dashboard is not a static site — its coach chat, resync
-- and settings endpoints are Vite dev-server middleware that spawn node
-- scripts and the `claude` CLI, so "the app" IS the dev server plus a browser
-- tab. This applet gives that server real app semantics: launch by icon, a
-- Dock presence while it runs, reopen-to-focus, and Quit stops the server.
--
-- Why a helper app runs the actual server (two hard-won macOS facts):
--   1. TCC attribution does not survive orphaning — a nohup/disown'd server
--      is reparented to launchd, loses its launcher's Documents grant, and
--      dies with a silent EPERM (the repo lives under ~/Documents).
--   2. Only Cocoa processes are offered TCC permission dialogs — a plain
--      shell-script bundle is silently denied, no prompt ever.
-- So the server runs as the BLOCKING child of "Trail Train Server.app", a
-- faceless Cocoa applet that can actually receive the one-time Documents
-- prompt and stays alive exactly as long as the server does. This applet is
-- the Dock face: Quit pkills vite, which unwinds npm → helper.
-- A fresh launch restarts the server (stopExistingServer), so opening the
-- app always runs the checkout's current code.
--
-- Accounts mode (docs/PRD-accounts.md): with ~/.trail-train/gate.json present
-- the helper runs the sign-in gate on the port instead (server-runner.sh), and
-- the gate runs the owner's vite on 38110 and everyone else's. Then `/` is a
-- sign-in redirect, so health asks the gate's own route, and Quit stops the
-- gate, which takes its backends down with it.
--
-- The server runs on the FIXED port below (strictPort in vite.config.ts), so
-- health checks and the dashboard URL are deterministic.
-- Built and installed by macos/build-app.sh (osacompile -s for stay-open).

property dashUrl : "http://localhost:38100"
-- absolute, not a bare "trail-train/..." substring: pkill -f matches the
-- whole command line, so an unanchored pattern would also catch a second
-- clone of this repo elsewhere, or an editor whose argv held the path. The
-- vite process argv carries this absolute path. (It still, by design, stops a
-- server for THIS repo you started by hand — one repo, one server.)
-- ($| --) anchors the end: still matches a vite launched with arguments
-- (--host), while excluding `vite build` / `vite preview` (their first arg is
-- a subcommand), and the pattern no longer matches its own text in the
-- `sh -c "pgrep -f ..."` line that stopExistingServer's check runs.
property killPattern : "/Users/brooks/Documents/git/trail-train/web/node_modules/.bin/vite($| --)"
-- The gate, as the helper starts it: `node` with this absolute path and no
-- arguments, so a worktree's gate (or one started by hand as a relative
-- `node gate/server.mjs`) never matches. A running gate stops its own
-- backends.
property gatePattern : "/Users/brooks/Documents/git/trail-train/gate/server.mjs$"
-- A backend a KILLED gate left running (kill -9, Force Quit): the gate
-- starts each one exactly as `<node> <this checkout>/web/node_modules/vite/
-- bin/vite.js --port <n> --host 127.0.0.1 --strictPort` (gate/supervisor.mjs,
-- viteCommand), detached, so with its gate gone its parent is launchd (pid 1).
-- Matched only then (pgrep -P 1) and only with exactly those arguments: a
-- live gate's backends, and this checkout's ordinary `npm run dev` (argv
-- node_modules/.bin/vite, its parent npm), never match. The owner's one
-- holds 38110, where the next gate's owner backend has to start. (A gate
-- starting up ends these itself too, from ~/.trail-train/backends; this is
-- for a launch that finds no gate at all, only what one left.)
property orphanPattern : "^[^ ]+ /Users/brooks/Documents/git/trail-train/web/node_modules/vite/bin/vite\\.js --port [0-9]+ --host 127\\.0\\.0\\.1 --strictPort$"
-- Ends each one: everything below it first, read in one pass before
-- anything is signalled (a coach run leads its own group, and an agent run
-- is started by a script the vite ran, so both are a level or two down, and
-- once their parent is gone they could no longer be found), each with the
-- group it leads, then its own group; TERM, and KILL to whatever is still
-- there after 5 s. Run by /bin/sh with the pattern as $1 (stopOrphanBackends).
property orphanStop : "desc() { for c in $(pgrep -P $1); do echo $c; desc $c; done; }; alive() { for c; do kill -0 -- -$c 2>/dev/null || kill -0 $c 2>/dev/null && return 0; done; return 1; }; sig() { s=$1; shift; for c; do kill -$s -- -$c 2>/dev/null || kill -$s $c 2>/dev/null; done; }; for p in $(pgrep -P 1 -f \"$1\"); do t=$(desc $p; echo $p); sig TERM $t; i=0; while [ $i -lt 20 ] && alive $t; do sleep 0.25; i=$((i+1)); done; alive $t && sig KILL $t; done; true"
-- Stops this checkout's gate: $1 is gatePattern, $2 the signal. TERM goes
-- to the gate (its group, when it leads one: the helper starts it so), and
-- the gate stops its backends and everything they started itself. KILL is
-- for a gate still there 10 s after TERM: hung, so it will stop nothing.
-- It is frozen first (STOP: it starts nothing more), then everything below
-- it is read in one pass while the tree still holds together — the vites, a
-- script one ran, and the `claude` runs those started detached, each in a
-- group and session of its own, which would otherwise be re-parented to
-- launchd and run on where no later gate or launch could find them — and
-- each of those, with the group it leads, is killed before the gate is.
-- Run by /bin/sh (stopServers); never matches its own shell.
property gateStop : "desc() { for c in $(pgrep -P $1); do echo $c; desc $c; done; }; for p in $(pgrep -f \"$1\"); do [ $p = $$ ] || [ $p = $PPID ] && continue; if [ \"$2\" = KILL ]; then kill -STOP $p 2>/dev/null; for c in $(desc $p); do kill -KILL -- -$c 2>/dev/null || kill -KILL $c 2>/dev/null; done; fi; kill -$2 -- -$p 2>/dev/null || kill -$2 $p 2>/dev/null; done; true"
property wasUp : false
-- set at each launch from gateConfigured(); the helper decides by the same file
property gated : false

on gateConfigured()
	try
		do shell script "test -f ~/.trail-train/gate.json"
		return true
	on error
		return false
	end try
end gateConfigured

on serverUp()
	-- Match a string only the dashboard serves, not a bare 200. strictPort
	-- means a foreign process already on 38100 makes OUR vite fail to start,
	-- and a bare status check would then treat the impostor as "up" and open
	-- the browser to it. The whole reason 38100 was chosen was to make a
	-- collision detectable — so detect it. The app's <title> is the marker
	-- (tt-yib.5: it used to be the race name, which changes per race).
	-- Behind the gate, `/` is a redirect to sign-in (or a 401) with no marker
	-- in it, so ask the gate's health route, which answers without a session.
	-- Its marker is its own: a plain vite serves its index page (title and
	-- all) for any path, and must not pass for a gate.
	if gated then
		set probeUrl to dashUrl & "/__gate/health"
		set marker to "Trail Train gate"
	else
		set probeUrl to dashUrl
		set marker to "Trail Train"
	end if
	try
		set body to do shell script "curl -s --max-time 2 " & probeUrl
		return body contains marker
	on error
		return false
	end try
end serverUp

on startServer()
	-- -g: launch in the background, never stealing focus. The helper nests
	-- inside THIS bundle (Contents/Helpers/), so resolve it from path to me —
	-- one visible app in /Applications, and the pair can never split up.
	set helperPath to POSIX path of (path to me) & "Contents/Helpers/Trail Train Server.app"
	do shell script "open -g " & quoted form of helperPath
	-- cold node_modules can take a while; poll rather than hope
	repeat 60 times
		if serverUp() then exit repeat
		delay 0.5
	end repeat
end startServer

-- A test or automation Chrome (the Playwright MCP's, with its profile under
-- ~/Library/Caches/ms-playwright*, or anything started with a remote-debugging
-- flag) is also "Google Chrome" to AppleScript, and a tell can land in it: a
-- tab there has no real microphone or speakers. While one is running, Chrome
-- isn't scripted at all.
on testChromeRunning()
	try
		do shell script "pgrep -f " & quoted form of "Google Chrome.*(ms-playwright|--remote-debugging-p(ipe|ort))"
		return true
	on error
		return false
	end try
end testChromeRunning

on openDashboard()
	-- Prefer focusing a tab already on this app over opening a new one: plain
	-- `open` hands off to the default browser (Chrome), which always makes a
	-- fresh tab, scattering sessions every time the Dock icon is clicked.
	-- Match by URL PREFIX, not equality, so a tab mid-navigation still counts
	-- as "this app's tab" and is refocused instead of duplicated. First use
	-- prompts for Automation access to Chrome (System Settings > Privacy &
	-- Security > Automation).
	-- handled: true once Chrome has focused or opened a tab, so an error
	-- after that point never falls back into a second, duplicate tab
	if testChromeRunning() then
		-- Hand the URL to the user's own Chrome: a new instance on the default
		-- profile passes it to the running one (Chrome's per-profile
		-- singleton) and exits, or becomes the user's Chrome if none is up.
		-- Always a new tab, but never one in the test browser.
		do shell script "open -n -a 'Google Chrome' --args " & quoted form of dashUrl
		return
	end if
	set handled to false
	try
		tell application "Google Chrome"
			-- activate FIRST: raising a window while Chrome is in the background
			-- can leave the previous window key; and if Chrome was not running,
			-- this restores its session, so a restored tab is found, not duplicated
			activate
			-- remember the window by id, not index: Chrome numbers windows front
			-- to back, so un-minimizing one renumbers the rest
			set targetWinId to missing value
			set targetTabIndex to 0
			repeat with w in (every window)
				set tabCount to count of tabs of w
				repeat with ti from 1 to tabCount
					if (URL of tab ti of w) starts with dashUrl then
						set targetWinId to id of w
						set targetTabIndex to ti
						exit repeat
					end if
				end repeat
				if targetWinId is not missing value then exit repeat
			end repeat
			if targetWinId is not missing value then
				set targetWin to window id targetWinId
				set active tab index of targetWin to targetTabIndex
				set handled to true
				try
					set minimized of targetWin to false
				end try
				set index of targetWin to 1
			else
				-- a new tab goes in a normal, visible window: an incognito one
				-- would not have the app's login, a minimized one shows nothing
				set hostWinId to missing value
				repeat with w in (every window)
					if (mode of w is "normal") and (minimized of w is false) then
						set hostWinId to id of w
						exit repeat
					end if
				end repeat
				if hostWinId is missing value then
					make new window
					set URL of active tab of window 1 to dashUrl
					set handled to true
				else
					tell window id hostWinId to make new tab with properties {URL:dashUrl}
					set handled to true
					set index of window id hostWinId to 1
				end if
			end if
		end tell
	on error errMsg number errNum
		-- log why, since from the outside a refusal looks exactly like "it
		-- still opens a new tab"
		try
			do shell script "echo " & quoted form of ("[launcher] Chrome tab focus failed (" & errNum & "): " & errMsg) & " >> ~/Library/Logs/TrailTrain.log"
		end try
		if errNum is -1743 then
			display notification "Allow Trail Train to control Google Chrome (System Settings > Privacy & Security > Automation) so a click returns to its open tab." with title "Trail Train"
		end if
	end try
	-- Chrome unreachable or Automation refused: the old behavior, never nothing
	if not handled then do shell script "open " & quoted form of dashUrl
end openDashboard

-- A fresh launch (the icon clicked while the Dock app isn't running) means
-- "give me the app as it is now", so a server already on the port from
-- this checkout is stopped first and a new one started: otherwise a
-- server left running for days (a manual `npm run dev`, or one that outlived
-- its Dock icon) keeps serving whatever it loaded, and quitting and
-- reopening the app changes nothing. Only a server matching killPattern or
-- gatePattern (this checkout's vite or gate) is stopped: a worktree's server,
-- or a stranger on the port, is never touched. A click while the app is
-- running (reopen) still just focuses the tab.
on stopExistingServer()
	if not (serverRunning(killPattern) or serverRunning(gatePattern) or orphansRunning()) then return -- none of ours running
	try
		do shell script "echo " & quoted form of ("[launcher] fresh launch: stopping the running server " & (current date)) & " >> ~/Library/Logs/TrailTrain.log"
	end try
	stopServers("TERM")
	-- wait for it to let go of the port (TERM first, KILL after 10 s). A
	-- gate closes its port first and then stops its backends, so wait for
	-- the gate itself to be gone: the next gate's owner backend needs 38110.
	repeat with i from 1 to 30
		if not (portBound() or serverRunning(gatePattern)) then return
		if i = 20 then stopServers("KILL")
		delay 0.5
	end repeat
end stopExistingServer

on serverRunning(pattern)
	try
		do shell script "pgrep -f " & quoted form of pattern
		return true
	on error
		return false
	end try
end serverRunning

on orphansRunning()
	try
		do shell script "pgrep -P 1 -f " & quoted form of orphanPattern
		return true
	on error
		return false
	end try
end orphansRunning

-- Backends a killed gate left running (orphanPattern); returns once they are
-- gone (at most ~5 s: TERM, then KILL).
on stopOrphanBackends()
	try
		do shell script "/bin/sh -c " & quoted form of orphanStop & " sh " & quoted form of orphanPattern
	end try
end stopOrphanBackends

-- Stop this checkout's server, whichever kind is up. vite by its command
-- line, as always. The gate through its process group: the helper starts it
-- as a group leader, and TERM lets it stop the backends it started before it
-- exits (with everything they started, detached coach runs included). KILL
-- gives it no such chance, so then everything below it goes first (gateStop).
-- A gate that does not lead a group (started under npm) has no group of its
-- own to signal, and only the gate is signalled. Backends a killed gate left
-- behind go too, whatever the signal (stopOrphanBackends escalates by itself).
on stopServers(sig)
	try
		do shell script "pkill -" & sig & " -f " & quoted form of killPattern
	end try
	try
		do shell script "/bin/sh -c " & quoted form of gateStop & " sh " & quoted form of gatePattern & " " & sig
	end try
	stopOrphanBackends()
end stopServers

on portBound()
	try
		do shell script "lsof -nP -iTCP:38100 -sTCP:LISTEN -t"
		return true
	on error
		return false
	end try
end portBound

on run
	stopExistingServer()
	set gated to gateConfigured()
	if not serverUp() then
		startServer()
		if serverUp() then
			set wasUp to true
			display notification "Server running at " & dashUrl with title "Trail Train"
		else
			display notification "Server failed to start — see ~/Library/Logs/TrailTrain.log (a Documents permission prompt may be waiting)" with title "Trail Train"
			quit
		end if
	else
		set wasUp to true
	end if
	openDashboard()
end run

-- double-clicking the icon while already running lands here: focus, don't fork
on reopen
	if not serverUp() then
		set gated to gateConfigured()
		startServer()
	end if
	openDashboard()
end reopen

-- keep the Dock state truthful: if the server dies out from under us, the
-- icon should not keep claiming it is running. wasUp gates it so a failed
-- FIRST start does not self-destruct mid-diagnosis.
on idle
	if serverUp() then
		set wasUp to true
	else if wasUp then
		quit
	end if
	return 15
end idle

on quit
	stopServers("TERM")
	continue quit
end quit

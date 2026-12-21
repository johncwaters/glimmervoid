# Cloud

The watcher, which runs the probes the server compiles and nudges the server on change, and the server's half of that link

## invariants
- changes reach the owning lane: A probe answer that changes reaches the lane that owns the probe as a nudge, and a probe's first answer never does.
  over: every probe the server delivers, from its first answer through each changed answer
  via: a probe whose GitHub answer changes nudges its lane, and the lane hears the watcher covers that probe
  because: a lost nudge leaves a lane showing stale data while its timers are off, and a nudge on a first answer would poll every lane each time the probe set changes
  kinds: none
- nudges carry the watcher key: The server acts only on a nudge signed with the watcher-to-server key, inside the clock skew window, seen once.
  over: forged signatures, stale timestamps, replays of an accepted nudge, and nudges signed with the server-to-watcher key
  via: the server refuses a nudge that is forged, stale, replayed or signed with the other direction key, and the watcher health check needs no signature
  because: a nudge makes the server spend GitHub calls, so an unsigned or replayed one would let anything that reaches the port drive the server's rate limit
  crossing: remote -> host
  kinds: none
- a silent remote watcher hands lanes back: A remote watcher that stops answering its status check, or whose nudges cannot reach the server, unlinks, so every lane returns to its own timers until it recovers.
  over: a remote watcher reached by URL, across answering, silent, nudges refused on the way back, and recovered
  via: a remote watcher links by URL and nudges its lane, and a watcher that stops answering or cannot nudge the server hands lanes back to their timers until it recovers
  because: every watcher lives in a doorman the server does not own, so there is no child exit event, so without the check a dead watcher or a broken doorman would leave lanes covered and their timers off
  crossing: remote -> host
  kinds: none
- one local doorman per server: A server starts at most one local doorman, finds it again by its port file, replaces it when Glimmervoid changes version, and the doorman stops once its tenant table is deleted.
  over: a first start, a second start at the same version, a start at a new version, and a deleted tenant table
  via: a server starts one local doorman found by its port file, replaces it when Glimmervoid changes version, and the doorman stops once its whole home is deleted
  because: the local doorman outlives the server, so without the lock, version check and table exit a restart would stack doormen, an update would keep running old code, and a removed home would leave a daemon behind
  kinds: none
- the watcher stands alone: The watcher's code, and everything it imports, reaches only the link contract, the signing core and its own files.
  over: every code file under cloud/watcher and every file it is allowed to import
  via: the watcher imports only the link contract, the link signing core and its own code, so it can run on a box with no server
  because: a server import would drag lane logic and secrets into it
  kinds: none
- user tokens have one writer: Only the doorman refreshes a tenant's GitHub user token, one refresh at a time, always from the newest sealed refresh token; the server notifies once two weeks before the connection ends and once when a refused refresh asks the carbon unit to reconnect.
  over: concurrent callers, a doorman restart mid-refresh, a refresh token two weeks from its end, a revoked refresh token, a disconnect during sign-in, and an App whose device flow is off
  via: only one refresh of a tenant GitHub user token runs at a time, a doorman restart refreshes from the newest stored refresh token, the server notifies once two weeks before the connection ends and once when a refused refresh asks for a reconnect, a disconnect outlasts a sign-in still finishing, and a disabled device flow reads as unavailable
  because: GitHub refresh tokens are single use and a refresh kills the old access and refresh tokens, so a second writer or a reused token loses the connection
  kinds: none
- a wake rechecks the watcher: A server whose idle-restart tick sees the wall clock jump more than 30 s past the tick runs its remote watcher status check at once, and a steady tick never does.
  over: a steady tick, a jump just under 30 s, and a three hour sleep
  via: a server rechecks its watcher at once when its local doorman stops or when it wakes from a sleep longer than 30 s, instead of waiting out the status timer, and a steady tick never does
  because: node timers stop while the machine sleeps, so after a long suspend the status check would wait out a minute or more of paused countdown
  kinds: none

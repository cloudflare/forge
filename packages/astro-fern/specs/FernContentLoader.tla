---- MODULE FernContentLoader ----
(*
 * Model of `fernContentLoader` in `packages/astro-fern/content-collections.ts`.
 *
 * Run:
 *   npx --yes everystate@0.4.1 \
 *     -config packages/astro-fern/specs/FernContentLoader.cfg \
 *     packages/astro-fern/specs/FernContentLoader.tla
 *
 * Action mapping (`packages/astro-fern/content-collections.ts`):
 *   CallLoad        -> loader.load() -> scheduleBuild(context, true)
 *   OnSourceChange  -> watcher onSourceChange() -> scheduleBuild(latestContext, false)
 *   BuildSucceed    -> runLoop(): loadFernContent() resolves, resolves currentWaiters
 *   BuildFail       -> runLoop(): loadFernContent() throws, rejects currentWaiters (or logs if none)
 *
 * Bounds (FernContentLoader.cfg):
 *   MaxSourceVersion = 2, MaxLoads = 2
 *)
EXTENDS Naturals

CONSTANTS
  MaxSourceVersion,  \* Bound on file changes on disk
  MaxLoads           \* Bound on explicit load() calls

VARIABLES
  \* Loader closure state (packages/astro-fern/content-collections.ts)
  watcherRegistered, \* BOOLEAN: load() has registered the file watcher
  running,           \* BOOLEAN: runLoop() is currently executing
  rebuildRequested,  \* BOOLEAN: another iteration is queued behind the in-flight build
  currentWaiters,    \* 0..MaxLoads: explicit load() callers awaiting the in-flight build
  nextWaiters,       \* 0..MaxLoads: explicit load() callers queued for the next build

  \* Source file and published store state
  sourceVersion,     \* 0..MaxSourceVersion: latest content revision on disk
  sourceBroken,      \* BOOLEAN: whether current disk content causes loadFernContent to throw
  buildingVersion,   \* 0..MaxSourceVersion: snapshot read when loadFernContent started
  buildingBroken,    \* BOOLEAN: whether the in-flight build will fail
  publishedVersion,  \* 0..MaxSourceVersion: last committed revision
  lastPublishedValid,\* BOOLEAN: TRUE once at least one build succeeded

  \* Explicit load() settlement accounting
  loadsStarted,      \* 0..MaxLoads: total explicit load() calls started
  loadsResolved,     \* 0..MaxLoads: explicit load() promises resolved
  loadsRejected      \* 0..MaxLoads: explicit load() promises rejected

vars == <<watcherRegistered, running, rebuildRequested, currentWaiters, nextWaiters,
          sourceVersion, sourceBroken, buildingVersion, buildingBroken,
          publishedVersion, lastPublishedValid,
          loadsStarted, loadsResolved, loadsRejected>>

Init ==
  /\ watcherRegistered = FALSE
  /\ running = FALSE
  /\ rebuildRequested = FALSE
  /\ currentWaiters = 0
  /\ nextWaiters = 0
  /\ sourceVersion = 0
  /\ sourceBroken \in {FALSE, TRUE}
  /\ buildingVersion = 0
  /\ buildingBroken = FALSE
  /\ publishedVersion = 0
  /\ lastPublishedValid = FALSE
  /\ loadsStarted = 0
  /\ loadsResolved = 0
  /\ loadsRejected = 0

\* Astro calls loader.load(context) -> registers watcher and calls scheduleBuild(context, true).
CallLoad ==
  /\ loadsStarted < MaxLoads
  /\ loadsStarted' = loadsStarted + 1
  /\ watcherRegistered' = TRUE
  /\ IF running
     THEN /\ rebuildRequested' = TRUE
          /\ nextWaiters' = nextWaiters + 1
          /\ UNCHANGED <<running, currentWaiters, buildingVersion, buildingBroken>>
     ELSE /\ running' = TRUE
          /\ rebuildRequested' = FALSE
          /\ currentWaiters' = nextWaiters + 1
          /\ nextWaiters' = 0
          /\ buildingVersion' = sourceVersion
          /\ buildingBroken' = sourceBroken
  /\ UNCHANGED <<sourceVersion, sourceBroken, publishedVersion, lastPublishedValid,
                 loadsResolved, loadsRejected>>

\* Watched source file changes on disk -> onSourceChange -> void scheduleBuild(latestContext, false).
OnSourceChange(broken) ==
  /\ watcherRegistered
  /\ sourceVersion < MaxSourceVersion
  /\ LET nextVer == sourceVersion + 1 IN
     /\ sourceVersion' = nextVer
     /\ sourceBroken' = broken
     /\ IF running
        THEN /\ rebuildRequested' = TRUE
             /\ UNCHANGED <<running, currentWaiters, nextWaiters, buildingVersion, buildingBroken>>
        ELSE /\ running' = TRUE
             /\ rebuildRequested' = FALSE
             /\ currentWaiters' = nextWaiters
             /\ nextWaiters' = 0
             /\ buildingVersion' = nextVer
             /\ buildingBroken' = broken
  /\ UNCHANGED <<watcherRegistered, publishedVersion, lastPublishedValid,
                 loadsStarted, loadsResolved, loadsRejected>>

\* Synchronous continuation after loadFernContent settles (while check + try/finally).
ContinueOrStop ==
  IF rebuildRequested
  THEN /\ rebuildRequested' = FALSE
       /\ currentWaiters' = nextWaiters
       /\ nextWaiters' = 0
       /\ buildingVersion' = sourceVersion
       /\ buildingBroken' = sourceBroken
       /\ UNCHANGED running
  ELSE /\ running' = FALSE
       /\ currentWaiters' = 0
       /\ nextWaiters' = 0
       /\ UNCHANGED <<rebuildRequested, buildingVersion, buildingBroken>>

\* Current loadFernContent(...) resolves -> resolves currentWaiters, then continues or stops.
BuildSucceed ==
  /\ running
  /\ ~buildingBroken
  /\ publishedVersion' = buildingVersion
  /\ lastPublishedValid' = TRUE
  /\ loadsResolved' = loadsResolved + currentWaiters
  /\ ContinueOrStop
  /\ UNCHANGED <<watcherRegistered, sourceVersion, sourceBroken, loadsStarted, loadsRejected>>

\* Current loadFernContent(...) throws -> rejects currentWaiters (or logs if none), then continues or stops.
BuildFail ==
  /\ running
  /\ buildingBroken
  /\ loadsRejected' = loadsRejected + currentWaiters
  /\ ContinueOrStop
  /\ UNCHANGED <<watcherRegistered, sourceVersion, sourceBroken,
                 publishedVersion, lastPublishedValid, loadsStarted, loadsResolved>>

Next ==
  \/ CallLoad
  \/ \E broken \in {FALSE, TRUE}: OnSourceChange(broken)
  \/ BuildSucceed
  \/ BuildFail

Spec == Init /\ [][Next]_vars /\ WF_vars(BuildSucceed \/ BuildFail)

----
\* Invariants and liveness properties

TypeOK ==
  /\ watcherRegistered \in BOOLEAN
  /\ running \in BOOLEAN
  /\ rebuildRequested \in BOOLEAN
  /\ currentWaiters \in 0..MaxLoads
  /\ nextWaiters \in 0..MaxLoads
  /\ sourceVersion \in 0..MaxSourceVersion
  /\ sourceBroken \in BOOLEAN
  /\ buildingVersion \in 0..MaxSourceVersion
  /\ buildingBroken \in BOOLEAN
  /\ publishedVersion \in 0..MaxSourceVersion
  /\ lastPublishedValid \in BOOLEAN
  /\ loadsStarted \in 0..MaxLoads
  /\ loadsResolved \in 0..MaxLoads
  /\ loadsRejected \in 0..MaxLoads

\* Every explicit load() call is either settled once or awaiting the current/next build.
WaiterAccounting ==
  loadsStarted = loadsResolved + loadsRejected + currentWaiters + nextWaiters

\* When idle, no rebuild or explicit load() waiter is left dangling.
IdleIsClean ==
  (~running) =>
    /\ ~rebuildRequested
    /\ currentWaiters = 0
    /\ nextWaiters = 0
    /\ loadsStarted = loadsResolved + loadsRejected

\* Once idle with valid source on disk, the published revision matches the latest source version.
QuiescentUpToDate ==
  (~running /\ watcherRegistered /\ ~sourceBroken) =>
    (lastPublishedValid /\ publishedVersion = sourceVersion)

EventuallyIdle == <>(~running)

====

---- MODULE ArtifactPublishPrune ----
(*
 * Model of artifact publication, store commit, and pruning in `astro-fern`.
 *
 * Run:
 *   npx --yes everystate@0.4.1 \
 *     -config packages/astro-fern/specs/ArtifactPublishPrune.cfg \
 *     packages/astro-fern/specs/ArtifactPublishPrune.tla
 *
 * Action mapping:
 *   PublishOps       -> packages/astro-fern/artifacts.ts: publishFernOperationArtifacts (operation blobs)
 *   PublishCatalog   -> packages/astro-fern/artifacts.ts: publishFernOperationArtifacts (catalog descriptor)
 *   CommitStore      -> packages/astro-fern/content-collections.ts: loadFernContent (store.clear + store.set)
 *   PruneOps         -> packages/astro-fern/artifacts.ts: pruneFernOperationArtifacts (validate + prune operations)
 *   PruneCatalogs    -> packages/astro-fern/artifacts.ts: pruneFernOperationArtifacts (prune catalogs)
 *   CrashKeepStore   -> process interruption leaving persisted Astro store intact
 *   CrashClearStore  -> process interruption with Astro content store cleared
 *
 * Bounds (ArtifactPublishPrune.cfg):
 *   Revs = {1, 2, 3}
 *)
EXTENDS Naturals

CONSTANTS
  Revs             \* Set of revision ids (each revision r needs operation blob r and catalog r)

VARIABLES
  diskOps,         \* Subset of Revs: operation blobs present on disk
  diskCatalogs,    \* Subset of Revs: catalog descriptors present on disk
  storeRev,        \* 0 (empty) or revision id committed in Astro content store
  phase,           \* "idle" | "published_ops" | "published_catalog" | "pruning_ops" | "pruning_catalogs"
  targetRev,       \* Revision currently being published (0 when idle)
  prevRev,         \* Previous storeRev passed to pruneFernOperationArtifacts (0 = undefined)
  pruneFailed,     \* BOOLEAN: pruneFernOperationArtifacts threw on missing retained artifact
  activeBroken     \* BOOLEAN: committed storeRev is missing its operation blob or catalog on disk

vars == <<diskOps, diskCatalogs, storeRev, phase, targetRev, prevRev, pruneFailed, activeBroken>>

Init ==
  /\ diskOps = {}
  /\ diskCatalogs = {}
  /\ storeRev = 0
  /\ phase = "idle"
  /\ targetRev = 0
  /\ prevRev = 0
  /\ pruneFailed = FALSE
  /\ activeBroken = FALSE

\* Step 1 of publishFernOperationArtifacts: write operation blobs.
PublishOps(r) ==
  /\ phase = "idle"
  /\ diskOps' = diskOps \cup {r}
  /\ targetRev' = r
  /\ phase' = "published_ops"
  /\ UNCHANGED <<diskCatalogs, storeRev, prevRev, pruneFailed, activeBroken>>

\* Step 2 of publishFernOperationArtifacts: write catalog descriptor.
PublishCatalog ==
  /\ phase = "published_ops"
  /\ diskCatalogs' = diskCatalogs \cup {targetRev}
  /\ phase' = "published_catalog"
  /\ UNCHANGED <<diskOps, storeRev, targetRev, prevRev, pruneFailed, activeBroken>>

\* loadFernContent: commit new revision to Astro content store after artifacts exist on disk.
CommitStore ==
  /\ phase = "published_catalog"
  /\ prevRev' = storeRev
  /\ storeRev' = targetRev
  /\ phase' = "pruning_ops"
  /\ activeBroken' = (activeBroken \/ ~(targetRev \in diskOps) \/ ~(targetRev \in diskCatalogs))
  /\ UNCHANGED <<diskOps, diskCatalogs, targetRev, pruneFailed>>

\* pruneFernOperationArtifacts: validate retained revisions and remove unreferenced operations.
PruneOps ==
  /\ phase = "pruning_ops"
  /\ IF prevRev = targetRev
     THEN /\ phase' = "idle"
          /\ targetRev' = 0
          /\ UNCHANGED <<diskOps, diskCatalogs, storeRev, prevRev, pruneFailed, activeBroken>>
     ELSE IF prevRev = 0 /\ \E c \in diskCatalogs : c /= targetRev
          THEN \* historyIsUnknown: retain existing artifacts without pruning
               /\ phase' = "idle"
               /\ targetRev' = 0
               /\ UNCHANGED <<diskOps, diskCatalogs, storeRev, prevRev, pruneFailed, activeBroken>>
          ELSE LET retained == IF prevRev = 0 THEN {targetRev} ELSE {targetRev, prevRev} IN
               IF ~(\A r \in retained : r \in diskCatalogs /\ r \in diskOps)
               THEN /\ pruneFailed' = TRUE
                    /\ phase' = "idle"
                    /\ targetRev' = 0
                    /\ UNCHANGED <<diskOps, diskCatalogs, storeRev, prevRev, activeBroken>>
               ELSE /\ diskOps' = diskOps \cap retained
                    /\ phase' = "pruning_catalogs"
                    /\ activeBroken' = (activeBroken \/ (storeRev /= 0 /\ ~(storeRev \in (diskOps \cap retained))))
                    /\ UNCHANGED <<diskCatalogs, storeRev, targetRev, prevRev, pruneFailed>>

\* pruneFernOperationArtifacts: remove unreferenced catalog descriptors.
PruneCatalogs ==
  /\ phase = "pruning_catalogs"
  /\ LET retained == IF prevRev = 0 THEN {targetRev} ELSE {targetRev, prevRev} IN
     /\ diskCatalogs' = diskCatalogs \cap retained
     /\ phase' = "idle"
     /\ targetRev' = 0
     /\ activeBroken' = (activeBroken \/ (storeRev /= 0 /\ ~(storeRev \in (diskCatalogs \cap retained))))
     /\ UNCHANGED <<diskOps, storeRev, prevRev, pruneFailed>>

\* Process crashes mid-step; Astro content store survives on disk.
CrashKeepStore ==
  /\ phase /= "idle"
  /\ phase' = "idle"
  /\ targetRev' = 0
  /\ UNCHANGED <<diskOps, diskCatalogs, storeRev, prevRev, pruneFailed, activeBroken>>

\* Process crashes and Astro content store is cleared (next build sees prevRev = undefined).
CrashClearStore ==
  /\ phase /= "idle"
  /\ storeRev' = 0
  /\ phase' = "idle"
  /\ targetRev' = 0
  /\ prevRev' = 0
  /\ UNCHANGED <<diskOps, diskCatalogs, pruneFailed, activeBroken>>

Next ==
  \/ \E r \in Revs : PublishOps(r)
  \/ PublishCatalog
  \/ CommitStore
  \/ PruneOps
  \/ PruneCatalogs
  \/ CrashKeepStore
  \/ CrashClearStore

Spec == Init /\ [][Next]_vars

----
\* Invariants

TypeOK ==
  /\ diskOps \subseteq Revs
  /\ diskCatalogs \subseteq Revs
  /\ storeRev \in Revs \cup {0}
  /\ phase \in {"idle", "published_ops", "published_catalog", "pruning_ops", "pruning_catalogs"}
  /\ targetRev \in Revs \cup {0}
  /\ prevRev \in Revs \cup {0}

ActiveAlwaysReadable == ~activeBroken
PruneNeverFails == ~pruneFailed

====

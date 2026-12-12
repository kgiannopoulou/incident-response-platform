# Service dependency map

Fireline records which services depend on which. The map is drawn from that data, impact and
blast radius are worked out along it, and the AI investigator walks it.

```
admin ─► service page: "Checkout API depends on PostgreSQL Primary (database, hard)"
            │  POST /services/:id/dependencies
            ▼  advisory lock per organization → same org? not itself? not a duplicate? no cycle?
        service_dependencies (organization_id, service_id → depends_on_service_id, kind, criticality)
            │
            ├─► GET /service-map            nodes (health, open incidents) + edges + "possible impact"
            ├─► GET /incidents/:n/blast-radius   affected · dependents · potentially affected · upstream
            └─► investigator: get_service_dependencies   paths, hard / soft, health → causes and impact
```

An edge `A → B` means **A depends on B**. Upstream of a service is what it depends on (places to
look for a cause); downstream is what depends on it (what it might take down).

## Data model (migrations 0013 and 0018)

`service_dependencies` was added in 0013 for the investigator as `(service_id, depends_on_service_id)`.
0018 gives each edge:

| Column | |
| --- | --- |
| `id` | so one dependency can be addressed (`DELETE …/dependencies/:dependencyId`) |
| `organization_id` | the owning organization. **Composite foreign keys** `(organization_id, service_id)` and `(organization_id, depends_on_service_id)` → `services (organization_id, id)` make a cross-organization edge impossible in the database, not only in the API |
| `kind` | `api`, `database`, `cache`, `queue`, `storage`, `auth`, `third_party`, `other` |
| `criticality` | `hard`: the dependent can't work without it. `soft`: it degrades or falls back |
| `description` | up to 200 characters ("Cart cache; falls back to Postgres") |
| `created_by` | who added it |

The pair `(service_id, depends_on_service_id)` is unique and `CHECK (service_id <> depends_on_service_id)`
forbids self-dependencies. Deleting a service deletes its edges (`ON DELETE CASCADE`). An incident
whose service was deleted keeps `service_id = NULL` and gets an empty blast radius rather than an
error. The migration backfills `organization_id` from the dependent service. It drops any old edge
whose two ends were in different organizations: the old API refused those, but the schema allowed them.

## Rules for a dependency

| Rule | Where | Answer |
| --- | --- | --- |
| Admins only | `requireAdmin` | `403` for responders (who can read everything) |
| Both services in the caller's organization | API + composite foreign keys | `404`, the same as a missing service |
| Not on itself | API + `CHECK` | `400` |
| Not twice | API + unique pair | `409` with the existing `dependencyId` |
| At most 50 per service | API | `400` |
| **No cycles** | API | `409` naming the loop: `Postgres → Checkout API → Auth Service → Postgres` |

**Cycles are refused.** A cycle in a dependency map is almost always a modelling mistake or a
design problem worth seeing. Without cycles, "upstream" and "downstream" mean something and the
map can be laid out left to right. Two services that really call each other can be recorded in the
direction that matters for failure, with a `description` saying the rest.

**Concurrency.** Every write first takes `pg_advisory_xact_lock(hashtext('service_dependencies'), organization_id)`.
The cycle check therefore sees every committed edge, and two requests can't each add half of a loop
(A → B and B → A at the same moment: one `201`, one `409`). Ten simultaneous copies of one edge give
one `201` and nine `409`s. Organizations don't block each other.

**Graph code still tolerates cycles.** Rows written before the rule, or by hand, can contain them.
Every traversal is breadth-first with a visited set and no recursion. The layout puts nodes on a
cycle next to the deepest dependency it could rank. Tests cover a 10,000-service chain.

## Endpoints

| | |
| --- | --- |
| `GET /services/:id` | the service with its open incidents (the service page) |
| `GET /services/:id/dependencies` | `dependsOn` and `dependents`, each with `dependencyId`, kind, criticality, description, status |
| `POST /services/:id/dependencies` | `{ dependsOnServiceId, kind?, criticality?, description? }` → `201` (admin) |
| `PATCH /services/:id/dependencies/:dependencyId` | change kind / criticality / description (admin) |
| `DELETE /services/:id/dependencies/:dependencyId` | `204` (admin); a dependency of another service is `404` |
| `PUT /services/:id/dependencies` | `{ dependsOn: [ids] }`, the older replace-the-list API; same rules, kept edges keep their kind |
| `GET /service-map` | `nodes` (health, team, open incidents, worst severity), `edges`, `atRisk`, `note` |
| `GET /incidents/:number/blast-radius` | `directlyAffected`, `dependents`, `potentiallyAffected`, `upstream`, `note` |

Additions, changes and removals are audited (`service.dependency_added` / `_updated` / `_removed`)
and publish `service.updated` for both services, so open maps and service pages refresh live.

## Health propagation: possible impact, not proof

A service is **unhealthy** when its own status is `outage` or `degraded` (derived from its open
incidents). Maintenance is planned and doesn't count. `propagateHealth()` walks downstream from
every unhealthy service, up to 6 hops. Every healthy service it reaches is **at risk**, with the
nearest unhealthy source, the path to it, and whether every link on that path is hard.

The map shows this as an amber dashed outline and a **Possible impact** tag, and draws the edges
towards the source in animated amber. The service's own colour still shows its own health: an
operational service that depends on a failing database stays green. Every place that shows impact
says the same thing in words:

> Possible impact, worked out from the dependency map: these services rely on something that is
> affected. It doesn't mean they are failing; check their own alerts and health.

The API never writes a derived status back. Impact is computed when it is read and never stored.

## Blast radius of an incident

`blastRadius()` starts from the services directly affected: the incident's service plus any other
service whose alerts were grouped into it. It returns:

| | |
| --- | --- |
| **Directly affected** | those services |
| **Dependent services** | depend on them directly (1 hop) |
| **Potentially affected** | depend on them through others (2–6 hops), with the path |
| **Possible upstream causes** | what they depend on (1–6 hops), with health and open incidents; the incident card sorts unhealthy ones first |

Each entry carries `hard` (a soft link anywhere on the path means "may only degrade") and the kind
of its last link. Among equally short paths, an all-hard one wins.

## The web pages

- **Service map** (`/service-map`): React Flow (`@xyflow/react`). Callers are on the left;
  databases and third parties on the right. Columns come from the longest dependency chain beneath
  each service, and rows are ordered by their neighbours' rows to cut crossings
  (`layoutGraph()`, pure and tested). Clicking a service opens its details beside the map: health,
  open incidents, dependencies both ways and a link to its page. A minimap appears past 25
  services. `?incident=N` switches to that incident's blast radius: roles are tagged and
  everything else is dimmed.
- **Service page** (`/services/<id>`): its neighbourhood (2 hops each way; clicking a node opens
  that service), open incidents, *Depends on* (admins add, change criticality or remove) and
  *Depended on by*.
- **Incident page**: a *Blast radius* card with the four lists and *View on map*.

![Service map](screenshots/service-map.jpg)

## The investigator

`get_service_dependencies` returns the walk in both directions with paths, kind, hard / soft,
status and open incidents. Each service reached becomes citable evidence (`service:<slug>`). The
agent's brief lists the same paths. The system prompt says to treat upstream as candidate causes
(unhealthy and hard ones first) and downstream as possible impact only. The offline investigator
uses the same data: transitive upstream services are in scope, its reasoning names the path for an
indirect dependency, and a soft link or an extra hop lowers the hypothesis's score. Its open
questions ask whether the dependents are affected, instead of claiming they are.

## Tests

- `packages/shared/test/service-graph.test.ts`: walks (shortest path, hard preferred, depth limit,
  cycles), cycle detection, health propagation (maintenance isn't a source, the nearest source
  wins), blast radius, layout (columns, cycles, unknown ends), a **10,000-service chain** and a
  **2,000-service / 6,000-edge** graph under 5 s, validation, and the investigator's use of paths.
- `apps/api/test/service-map.test.ts`: CRUD with audit and roles; self / duplicate / unknown-kind /
  51st dependency refused; **organization isolation** in the API and in the database (composite
  foreign key and `CHECK`); **cycles** through POST and PUT; **concurrent** updates (two halves of a
  cycle, ten copies of one edge, add / remove / patch racing); the map with possible impact and
  another organization's empty view; blast radius; **deleted services**; a **400-service,
  1,200-edge** graph with a cycle refused through all of it.
- `apps/worker/test/investigator.test.ts`: the dependency tool several hops each way with paths,
  criticality and health, a hand-written cycle, another tenant's identically named service
  invisible, and the brief carrying the map.

# n8n-nodes-factuarea

An n8n **trigger node** for [Factuarea](https://factuarea.com). It starts a
workflow when Factuarea delivers a signed webhook event: an invoice is paid, a
quote is accepted, a store order is invoiced, and so on.

The node registers its own webhook destination in your Factuarea account when
you activate the workflow, verifies the HMAC-SHA256 signature of every delivery
it receives, and removes the destination again when you deactivate the workflow.

The trigger has two modes. **Company** mode, the default, listens to the events
of one company. **Account** mode listens to the events of a whole Factuarea
account: the account's own tax ids, the accounts it manages, and the account's
own events such as `account.member_added`. See
[Listening to a whole account](#listening-to-a-whole-account).

This package contains **one trigger node and one credential**. It does not
create, read or modify anything in Factuarea beyond its own webhook destination.
To call the Factuarea API from a workflow, use n8n's HTTP Request node against
the [public API](https://docs.factuarea.com), or the MCP Client Tool node
against `https://mcp.factuarea.com`.

There is no action node for Factuarea's ERP operations — creating a sales order,
confirming it, posting a goods receipt — and that is a recorded decision rather
than an omission. [docs/ACTION-NODE-DECISION.md](docs/ACTION-NODE-DECISION.md)
holds the reason it was taken, the date, what would reopen it, and a worked
example of writing to Factuarea from a workflow with the credential this package
already ships.

---

## Before you install: Factuarea must be able to reach your n8n

**Read this first. It decides whether the node can work for you at all.**

Factuarea delivers webhooks only to addresses that are:

1. **HTTPS.** A destination URL that does not start with `https://` is rejected
   when the trigger tries to register it.
2. **Reachable on the public internet.** A destination that resolves to a
   private network address (RFC 1918, loopback, link-local, CGNAT, IPv6 ULA) is
   rejected **permanently, with no retry**, at delivery time.

So a self-hosted n8n that is only reachable from an internal network **will
never receive a delivery**. The workflow will activate, the destination will be
registered, events will be recorded in Factuarea, and nothing will ever arrive.

Your options:

- Put the n8n instance behind a public HTTPS address (a reverse proxy with a
  certificate, or a tunnel such as Cloudflare Tunnel or ngrok).
- Or run the workflow on n8n Cloud, which is already publicly addressable.

There is no setting in this node, and no configuration in Factuarea, that lifts
this restriction. See [docs/LIMITATIONS.md](docs/LIMITATIONS.md) for the full
measurement and for the other four limitations you should know about before you
build on this node, and for the five that apply only to Account mode.

---

## Requirements

- n8n with community nodes enabled.
- Node.js 22 or newer (the `engines` requirement of this package; `n8n-workflow` 2.x pulls in `isolated-vm`, which needs Node 22).
- A Factuarea account with an API key.

## Installation

In your n8n instance:

1. Go to **Settings > Community nodes**.
2. Select **Install a community node**.
3. Enter `n8n-nodes-factuarea` and confirm.

For a self-hosted instance you can install it from the command line instead:

```bash
npm install n8n-nodes-factuarea
```

Restart n8n. **Factuarea Trigger** then appears in the node panel.

## Creating the credential

The node uses one credential type, **Factuarea API**, with four fields:

| Field | What it is |
| --- | --- |
| **API Key** | An API key from Factuarea (**Settings > Developers > API keys**). Stored encrypted by n8n and masked in the editor. |
| **Base URL** | Root of the Factuarea public API including the version segment, and nothing after it. Defaults to `https://api.factuarea.com/v1`. Change it only if the key belongs to a different Factuarea environment. It must start with `https://`; plain `http://` is accepted only for `localhost` and other loopback addresses. **Do not put a company in it**: the event catalogue and the credential test hang from this same root, and a base URL carrying a company breaks both. |
| **Default Company ID** | Optional. UUID of the Factuarea company this key works with, used by a trigger that leaves its own **Company ID** field empty. Fill it in when the account works with a single company, so it is typed once instead of once per workflow. |
| **Default Account ID** | Optional. UUID of the Factuarea account this key belongs to, used by a trigger in **Account** mode that leaves its own **Account ID** field empty. You type it: the node never derives it from the key. Company mode ignores it. |

The key needs four scopes, and the trigger fails with a message naming the
missing permission if any of them is absent:

| Scope | Why the node needs it |
| --- | --- |
| `events:read` | Read the event catalogue that fills the **Events** picker. |
| `webhooks:write` | Register the webhook destination when the workflow is activated. |
| `webhooks:read` | Check that the destination it registered still exists. |
| `webhooks:delete` | Remove the destination when the workflow is deactivated. |

Account mode needs the same four scopes, with two more requirements on the key
itself: it must be a **live** key (`fact_live_`), and the user who issued it must
be an owner or an admin of the account with access to all of its tax ids. See
[Listening to a whole account](#listening-to-a-whole-account) and
[docs/LIMITATIONS.md](docs/LIMITATIONS.md).

Press **Test** on the credential to check it. The test performs a read-only
`GET /v1/event-catalog`: it creates nothing, and it exercises the same scope the
event picker needs, so a key that passes the test can actually fill the picker.
It does **not** check the company: the catalogue is the same for every company
(see below), so a passing test says the key works, not that the company is right.

## Choosing the company

Every webhook route of the Factuarea public API carries the company in its path:

```
POST   /v1/companies/{company}/webhook-endpoints
GET    /v1/companies/{company}/webhook-endpoints/{webhook_endpoint}
DELETE /v1/companies/{company}/webhook-endpoints/{webhook_endpoint}
```

`{company}` is the **UUID** of the company, as shown in Factuarea
(**Settings > Companies**). It is never a tax id.

So the node has a **Company ID** field, and it is the first one in the editor.
Fill it in with that UUID, or leave it empty and put the UUID in **Default
Company ID** on the credential; the field on the node wins when both are filled.
With neither filled the workflow refuses to activate and the message names both
fields — the node does not choose a company for you, and neither does Factuarea
any more.

Changing the company after the workflow has been activated points the trigger at
a different company. Deactivate and activate it again so the destination is
registered where the events are produced.

**The event catalogue is the exception, and that is deliberate.** It stays at
`GET /v1/event-catalog`, with no company in the path, because it enumerates what
Factuarea can emit and that list is identical for every company. Two consequences
you can rely on: the **Events** picker fills itself while **Company ID** is still
empty, so the two can be filled in either order, and pressing **Test** on the
credential works before any company has been chosen.

## Choosing events

The **Events** field is a multi-select that is filled from the **live** Factuarea
event catalogue (`GET /v1/event-catalog`) using the selected credential, and it
offers only the entries the catalogue marks as `available`.

Nothing is hardcoded in the package. Two consequences:

- An event Factuarea has announced but cannot emit yet is **not** offered.
  Subscribing to one would be rejected by the API, so offering it would only
  produce a confusing failure at activation time.
- When Factuarea adds an event, it appears in the picker without you having to
  update this package.

If the catalogue cannot be read, the field stays empty and the node reports that
the list could not be loaded. It does not fall back to a built-in list, because
a stale list would offer events the API refuses.

### The ERP families are already in the picker

Factuarea's ERP publishes 41 events in eight families:

| Family | Events | Examples |
| --- | --- | --- |
| Sales orders (`sales_order.*`) | 11 | `sales_order.confirmed`, `sales_order.served`, `sales_order.email_failed` |
| Purchase orders (`purchase_order.*`) | 8 | `purchase_order.sent`, `purchase_order.received`, `purchase_order.overdue` |
| Goods receipts (`goods_receipt.*`) | 3 | `goods_receipt.posted` |
| Warehouses (`warehouse.*`) | 3 | `warehouse.archived` |
| Stock reservations (`stock_reservation.*`) | 3 | `stock_reservation.released` |
| Stock transfers (`stock_transfer.*`) | 3 | `stock_transfer.dispatched`, `stock_transfer.received` |
| Delivery-note fulfilment (`fulfilment.*`) | 5 | `fulfilment.in_transit`, `fulfilment.failed` |
| Returns (`return.*`) | 5 | `return.requested`, `return.refunded` |

The three events of store orders (`order.received`, `order.invoiced`,
`order.refunded`) sit next to them. On 2 December 2026 the catalogue lists 215
event types in all, every one of them `available`.

**They appear in the picker with the version of this package you already have,
and no update of it makes them appear.** That is worth stating plainly, because
the assumption usually runs the other way. The picker reads the catalogue over
the network each time you open it, so a family Factuarea publishes after this
package was released arrives on its own. If you are waiting for a release that
adds ERP events, there is nothing to wait for and nothing to ask for: opening an
issue requesting one would be asking for a version whose only content would be
the version number.

An ERP event Factuarea has announced but cannot emit yet behaves like every other
announced event: the catalogue returns it with a `status` of `coming_soon`, the
picker leaves it out, and it starts being offered — again with no update here —
once Factuarea begins emitting it. The catalogue announces none today. To see
where each event stands, read the catalogue itself: `GET /v1/event-catalog`
returns one entry per event with its `name`, `category`, `description` and
`status`, and pressing **Test** on the credential exercises that same call. It
is also documented at <https://docs.factuarea.com/guides/events>.

Some ERP events do not come from a user's action but from a scheduled sweep that
Factuarea runs. `purchase_order.overdue` is the example: it is emitted once for
each expected delivery date of a purchase order that has passed, and it can be
emitted again if that date changes. Events like this reach the picker the same
way as the rest, with no update of this package.

The public events for sales orders, delivery notes and stock transfers can be
emitted at more moments and with more fields than before (a received return, an
invoice created from a delivery note, a transfer with its locations and its
labelled status). They reach the picker the same way, with no update of this
package.

None of this adds a permission to the node. The picker needs `events:read` and
nothing more, whichever family it lists, because the catalogue is one global
endpoint rather than one endpoint per resource: the four scopes in the table
above are still the four. Calling an ERP **write** from a workflow does need its
own scope on the key — see
[docs/ACTION-NODE-DECISION.md](docs/ACTION-NODE-DECISION.md).

The selection is sent to Factuarea **when the workflow is activated**. Changing
it later takes effect on the next activation: the destination is created once,
with the events chosen at that moment.

## Listening to a whole account

Set **Listen On** to **Account** and the trigger registers an **account webhook**
instead of a company one:

```
POST   /v1/accounts/{account}/webhooks
GET    /v1/accounts/{account}/webhooks/{webhook}
DELETE /v1/accounts/{account}/webhooks/{webhook}
```

Everything else about the lifecycle is the same as in company mode. Activating
the workflow creates the destination and keeps its secret; deactivating removes
it; the trigger never adopts a destination it did not create. A workflow saved
before this option existed has no **Listen On** value and behaves exactly as
Company mode: nothing about it changes.

**The account.** Fill in **Account ID** on the node, or **Default Account ID** on
the credential; the node field wins when both are filled. With neither filled the
workflow refuses to activate and the message names both fields. You type the
UUID yourself: the node does not pick the account from the key. Call
`GET /v1/me` with your API key and read `data.account.id`; the same UUID appears
in the example requests of Factuarea under **Developers**, for instance in the
cURL example that lists the companies of your account.

**The events.** In Account mode the **Events** picker offers the available events
of the public catalogue, read live as in Company mode, plus the seventeen
`account.*` events of the account itself:

| Group | Events |
| --- | --- |
| Members and ownership | `account.member_added`, `account.member_removed`, `account.member_role_changed`, `account.owner_transferred`, `account.member_grant_changed` |
| Access between accounts | `account.access_granted`, `account.access_revoked`, `account.access_level_changed` |
| Managed accounts | `account.managed_account_provisioned`, `account.managed_account_claimed`, `account.management_ended` |
| Tax ids and imports | `account.nif_added`, `account.nif_transferred`, `account.nif_archived`, `account.import_completed` |
| Seats and offers | `account.seats_updated` (the contracted seats of the account, or its pending seat reduction, changed), `account.offer_package_ended` (an offer package applied to the account ended) |

An account webhook can subscribe to both kinds at once, so tax-id events such as
`invoice.paid` and `account.*` events can start the same workflow. Company mode
never offers an `account.*` event, because a company webhook refuses them. The
seventeen names are a fixed list in the package, because no API route serves
them; the last two, in the **Seats and offers** row, arrived with version 0.3.0.
See [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

**The relationship filter.** **Account Relationship** is `Own` (the tax ids of
your account), `Managed` (the tax ids of the accounts your account manages) or
`All` (the default). It is sent to Factuarea when the workflow is activated and
fixed for that destination. Each delivered event says which of the two it is,
`own` or `managed`, and never `all`.

**The tax id filter.** **Company ID Filter** is optional. When it holds a company
UUID, an event whose `company_id` is a different one is acknowledged with `200`
and dropped without starting the workflow, so Factuarea does not retry it. An
event with no `company_id`, one that belongs to the account itself, always starts
the workflow. This is a filter on delivered events only: the destination still
receives every event of the account. The filter runs after the signature check
and before deduplication.

**The item.** Besides the keys of a company delivery, the item carries
`account` (`{ "id": "<account uuid>" }`), `account_relationship` (`own` or
`managed`) and `company_id` (the tax id the event is about, or `null`). The same
relationship travels in the `Factuarea-Account-Relationship` header. The
signature, the timestamp tolerance, the two-signature rotation window and the
deduplication on the event `id` are the ones of Company mode. See
[docs/SIGNATURE-VERIFICATION.md](docs/SIGNATURE-VERIFICATION.md).

**Requirements and exclusions.**

- **A live key.** An account webhook is written only with a `fact_live_` key; the
  node refuses a `fact_test_` key before sending anything.
  Test endpoints are created from the Factuarea dashboard only.
- **An owner or admin issuer.** The key must have been issued by an owner or an
  admin of the account, with access to all of its tax ids.
- **No OAuth.** The credential is an API key. Account webhook operations are not
  available to an OAuth token, so there is no OAuth credential for this mode.
- **The plan.** Account webhooks depend on the plan of the account, and each plan
  caps how many account endpoints can exist.

Each of these has a catalogued message in the node and a section in
[docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## Node parameters

| Parameter | Default | What it does |
| --- | --- | --- |
| **Listen On** | `Company` | `Company` listens to one company, `Account` to a whole account. Read when the workflow is activated. |
| **Company ID** | none | Company mode only. UUID of the Factuarea company whose webhook destinations this trigger manages. Required, unless the credential carries a **Default Company ID**. |
| **Account ID** | none | Account mode only. UUID of the Factuarea account whose events this trigger listens to. Required, unless the credential carries a **Default Account ID**. |
| **Account Relationship** | `All` | Account mode only. `Own`, `Managed` or `All`. Sent when the workflow is activated and fixed for that destination. |
| **Company ID Filter** | none | Account mode only. Optional company UUID. Events of another company are acknowledged and dropped. |
| **Events** | none | The Factuarea events that start this workflow. Required. |
| **Timestamp Tolerance (Seconds)** | `300` | How far the timestamp signed into a delivery may sit from this instance clock, in either direction, before the delivery is rejected even though its signature is correct. Range 30 to 3600. |
| **Skip Repeated Events** | `true` | Answer a repeated delivery of an event already processed with success and drop it, instead of producing a second item. |

Raising the tolerance widens the window in which a captured delivery could be
replayed against this workflow. Lowering it below the real clock difference
between your instance and Factuarea rejects every delivery, and that rejection
looks exactly like a wrong secret. Change it only when correctly signed
deliveries are being rejected.

## Example workflow

Send a message to a chat channel whenever an invoice is paid.

1. Add **Factuarea Trigger**. Select your Factuarea API credential.
2. In **Company ID**, paste the UUID of the company from Factuarea
   (**Settings > Companies**) — unless the credential already carries a
   **Default Company ID**.
3. In **Events**, pick `invoice.paid`.
4. Leave **Timestamp Tolerance** at `300` and **Skip Repeated Events** on.
5. Connect a **Slack** (or Discord, or Gmail) node and compose the message from
   the trigger output, for example:

   ```
   Invoice {{ $json.data.invoice.number }} was paid.
   ```

6. **Activate** the workflow. Activation registers the webhook destination in
   Factuarea, on the company you named; deactivation removes it.

To exercise the whole path without waiting for a real event, use Factuarea's
test delivery: **Settings > Developers > Webhooks**, pick the destination the
trigger created, and send a test event. A test delivery arrives with `test:
true` in the body.

## What the trigger emits

One item per accepted delivery. The item carries the event body exactly as
Factuarea published it, with **no key renamed, flattened or dropped** — a
workflow built on these keys keeps working — plus one field of its own,
`delivery_id`:

```json
{
  "id": "0198f3c2-7a41-7c3e-9d2b-5f6a1b8c4d0e",
  "type": "invoice.paid",
  "api_version": "2026-01-01",
  "created": 1767225600,
  "livemode": true,
  "test": false,
  "correlation_id": null,
  "data": {
    "invoice": { "id": "0198f3c2-7a41-7c3e-9d2b-5f6a1b8c4d0f" }
  },
  "delivery_id": "0198f3c2-7a41-7c3e-9d2b-5f6a1b8c4d10"
}
```

| Key | Meaning |
| --- | --- |
| `id` | UUID v7 of the event. Stable across retries. |
| `type` | Event name, `<category>.<action>`. |
| `api_version` | Contract version the payload was built for, or `null`. |
| `created` | Unix timestamp, in seconds, at which the event was recorded. |
| `livemode` | `false` for events produced by a sandbox company. |
| `test` | `true` when the delivery was triggered as a test from the dashboard. |
| `correlation_id` | Ties the event to the internal chain that produced it, or `null`. |
| `data` | The payload, keyed by resource name. |
| `delivery_id` | UUID v7 of **this delivery attempt**, taken from the `Factuarea-Delivery-Id` header. Added by this node; not part of the event body. |

`delivery_id` is the only field the node adds. It exists so a workflow can tell
a **retry from a new event without inspecting the body**: `id` is stable across
retries of the same event, while `delivery_id` changes on every attempt. Two
items with the same `id` and different `delivery_id` are the same event
delivered twice.

`data` holds a **thin reference** to the affected resource. Fetch the full
representation from its own endpoint when you need more than the identifier.

Two fields are easy to confuse. `livemode` reflects the environment the key
belongs to (live or sandbox). `test` says whether **this particular delivery**
was triggered as a test from the Factuarea dashboard. They are independent:
`livemode: true, test: true` is a valid combination.

## How the trigger answers a delivery

| Situation | HTTP status | Why |
| --- | --- | --- |
| Signature verified, event accepted | `200` | The workflow runs and one item is produced. |
| Repeated event, deduplication on | `200` | Factuarea treats it as delivered and stops retrying. Answering with an error would cause more retries of an event already handled. |
| Signature invalid, or timestamp outside tolerance | `401` | Factuarea treats a 4xx as a permanent failure and does not retry. Retrying would not make a wrong signature right. |
| Internal failure while handling the delivery | `5xx` | Factuarea retries with exponential back-off, which is what a transient failure needs. |

## Verifying the signature yourself

If you would rather receive deliveries with n8n's generic Webhook node, or with
your own service, you can verify the signature without this package.
[docs/SIGNATURE-VERIFICATION.md](docs/SIGNATURE-VERIFICATION.md) describes the
signed material, the algorithm, the multi-candidate header format used during
secret rotation and the constant-time comparison, with a worked example and
golden vectors, in enough detail to reimplement it in any language.

The same procedure is documented by Factuarea at
<https://docs.factuarea.com/guides/webhooks>.

## Documentation in this repository

| Document | Contents |
| --- | --- |
| [docs/LIMITATIONS.md](docs/LIMITATIONS.md) | The five measured limitations of this node, the five that belong to Account mode, and what to do about each. |
| [docs/SIGNATURE-VERIFICATION.md](docs/SIGNATURE-VERIFICATION.md) | The delivery signature, reimplementable without this package. |
| [docs/RELEASING.md](docs/RELEASING.md) | How a version of this package is published, including the manual npm step. |
| [docs/ENGLISH-ONLY.md](docs/ENGLISH-ONLY.md) | Why this repository is written in English while the rest of Factuarea is not. |
| [docs/MCP-REGISTRY.md](docs/MCP-REGISTRY.md) | The decision on listing the Factuarea MCP server in n8n's MCP servers registry. |
| [docs/ACTION-NODE-DECISION.md](docs/ACTION-NODE-DECISION.md) | Why this package publishes no action node for the ERP, and how to write to Factuarea from a workflow instead. |
| [docs/PULL-REQUEST-COMPANY-AXIS.md](docs/PULL-REQUEST-COMPANY-AXIS.md) | The review and release note for the company-axis change: what it breaks, what to check, and the publication step, which is not performed here. |
| [docs/PULL-REQUEST-ACCOUNT-MODE.md](docs/PULL-REQUEST-ACCOUNT-MODE.md) | The review and release note for Account mode: what it adds, what to check, and the publication step, which is not performed here. |
| [CHANGELOG.md](CHANGELOG.md) | What each version contains. |

## Support

- Factuarea documentation: <https://docs.factuarea.com>
- Issues with this package: <https://github.com/factuarea/factuarea-n8n-nodes/issues>

## License

[MIT](LICENSE)

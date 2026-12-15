# Pair one managed Windows installation in DM Panel

## Store operator

1. Sign in to **DM Panel** as the non-POS SuperAdmin of the destination store. Open **Label Ninja → Ασύζευκτες εγκαταστάσεις**. Check the store name and code above the list.
2. Identify the PC from its hostname, installation or KDS server ID, latest activity and IP addresses. Several PCs can share a WAN address. A dash means no address was reported.
3. Select **Σύζευξη με [store]** on one row. The Panel session authorizes the selection. No Admin Panel approval, Systems token, Pair browser code or interaction with Windows is needed.
4. Wait for the first authenticated sync. If the response is lost, the page reads status only. **Ανανέωση κατάστασης** checks again. If the request expired, verify the current row before choosing it again. A delayed or ambiguous result is not permission to reassign a PC or to print.

Pairing connects one Label Ninja installation. It never schedules a print or changes another store's configuration. Printer selection and commissioning are separate operations.

## Eligibility and isolation

- A managed KDS is visible only in its current store and group. Both the KDS claim and the active registration must match the hardware, revision and managed installation key.
- An installation without a KDS claim is visible only to stores of its DM Support-confirmed chain. Configure only verified, single-chain mesh mappings in DM Support (`labelNinjaChainsByMesh`). Unknown or mixed chains stay hidden. The first successful allocation reserves the installation in a transaction. Pairing never creates a KDS record.
- Group, store and operator come from the trusted gateway and the revalidated DM Panel session. The displayed generation binds the selection to that operator, destination and managed offer. Neither an IP address nor a hostname proves ownership. The private issuer rechecks the role, evidence and device state at dispatch.
- The API can read only the required fields of an individual Panel role and can check it transactionally. The store session cannot authorize a test print. Existing office, technician, Systems and browser permissions are separate.

## Release and recovery

1. Verify the signed managed Windows package and the public receipt writer in the [private issuer guide](https://github.com/dmngr/label-printer-cloud-customer-pairing#dm-panel-store-pairing). Deploy verifier and issuer first, followed by catalog-sync and the Customer API with its reviewed role. Stage the Panel on DEV with fixture data before production. A DEV alias resolving to the production revision is a shared target.
2. Verify two PCs sharing a WAN IP, a wrong store selection, an unassigned PC of another chain, expired evidence, a revoked role and duplicate clicks. Use a designated test store for any live writes. Never perform bulk assignment.
3. An empty list can mean an offline, previously paired, unsupported or unrecognized PC. Check the signed client version, managed installation receipt, current KDS claim or confirmed chain, and fresh signed presence. A previous single-machine pilot may report no LAN IP. Do not copy device credentials.
4. After a delayed sync, inspect the existing consent, dispatch and catalog receipt before taking action. Never clear a binding or replay a print to troubleshoot pairing.
5. For rollback, stop new inventory decisions at the private scope switch. Restore the prior Panel, API and catalog packages and roles, then the private stack settings. Preserve bindings, credentials, prior print receipts and the pilot writer. Disable the shared writer before removing its role.

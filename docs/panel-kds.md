# Historical KDS pilot and separate commissioning print

For new installations use [one-click store pairing](panel-unpaired.md). The older service activation below describes the original pilot only. Never repeat a recorded test print.

## Original pilot procedure

1. Sign in to DM Panel and select Crats Aristotelous (193624). Open **Local Servers → KDS 2**. The store SuperAdmin sees the current Label Ninja connection status.
2. On first activation select **Ενεργοποίηση και σύνδεση** once. If the card reports a pending activation, refresh its status. The same store card can complete the activation once the Systems handoff is available. If the service is already active, select **Σύνδεση Label Ninja** once. The request names the installation offer displayed by the card. The Windows application picks it up in the background. Use **Ανανέωση κατάστασης** until the first sync is reported. The card reports a pending request separately from a connected installation.
3. When the card reports that KDS 2 and its OCOM are ready, select **Ένα δοκιμαστικό 55 × 25 mm στον OCOM** once. After a timeout, refresh the status. The permanent commissioning receipt is shared with the existing Cloud routes. A recorded test consumes the single test even when the outcome is uncertain.
4. Record the last observed stage. Cloud acceptance, local app acceptance, Windows spooler submission and visible paper are distinct outcomes. Physical output requires observation at the printer.

This procedure uses the active store session. The audit identifies the actual Panel account, e.g. `crats-193624`. DM-SOFT, a browser invitation, password reentry and kitchen-screen access are unnecessary.

## First release

The pilot is limited to the managed server `kds-crats-aristot-kds2-193624`, hostname `crats-aristot-kds2` and installation `e21d23cf-b9d7-47ad-a8d4-087cc48b71d5`. The app version is 1.0.139. Test jobs use the reported queue `OCBP-401DT`, one copy, and the pinned 55 × 25 mm fingerprint of `CRATS-ARISTOTELOUS-PRODUCT-55X25-R1`.

The Panel gateway authenticates the store account. The Cloud validates the session with the issuing Panel endpoint and checks the current non-POS SuperAdmin role. Label Ninja's existing Systems integration directory supplies the independent authority of the gateway for this pilot. This is a service entitlement shared by authorized store operators. Its read-only status can be diagnosed separately from the user's session.

- The reviewed gateway's system ID is `dm-panel-kds-tp61myc63b`. Its enabled, unexpired Systems grant must belong to `crats`, have exactly store `193624`, and carry the dedicated installation-scoped commissioning and test-print permissions. Ordinary discovery and print credentials do not authorize either action. The server-side adapter reads the integration credential from its designated SecureString and proves possession through the normal Systems token lookup. The private Systems activation function delivers an independently issued credential for the store and installation after verifying the request. The Customer API can invoke only that function and cannot create Systems credentials. The adapter has read-only access to that one parameter. The browser and the store operator never receive the integration credential.
- Release the private issuer and its transactional read permission first. Release the Customer API from its reviewed tree, then the authenticated Panel gateway method and the DM Panel client. Deploy the private Systems activation function before updating the Customer API and the store card. A pending activation expires in 15 minutes. A refreshed offer requires a new confirmation. The consumer can record the request before the service entitlement is available. Connection and test printing still require a live entitlement. Verify the store, grant expiry and revision, the signed installation offer, live inventory and existing receipt before the first production test.
- The issuer rechecks the grant, live store role, hardware binding, server registration, offer and generation when committing the encrypted device credential. The print transaction rechecks the role and print entitlement. Disabling or rotating the grant through its owning service fences outstanding submissions.
- On a failed deployment, restore the previous Panel and gateway revisions, then the previous Customer API and issuer versions as needed. Check for an existing consent or commissioning receipt before resuming the pilot. Preserve the receipt during rollback.

# Technician CLI

Run Node.js 24 and `cloudflared` on the technician’s workstation. All device actions use the installed Windows background client. Keep the kitchen screen available throughout.

## Configure the service

Release the private enrollment issuer and its restricted transaction permission first. Release the customer API and its IAM policy second. Preserve the running issuer stack parameters, including consent stream consumption. Keep the previous packages, templates, role policies and configuration for rollback. The two services use the existing enrollment table. No table backfill is required.

Use two dedicated **human** Cloudflare Access applications owned by the company for Label Ninja. The technician application permits the intended workforce identities. The management application permits the authorized store-access managers. Verify the Access policies, team issuer, application URLs and audiences in the company's authoritative account. The customer API validates signed single-audience human assertions and their expiry against that issuer. Changing a technician application's issuer or audience changes the technician ID and requires reassignment.

In the existing deploy tool, omit `--technician-config` to preserve the Lambda’s current settings. An unconfigured deployment returns HTTP 503 on the new routes. To enable them, prepare a JSON object with the following public configuration values from those applications:

| JSON key | Value |
| --- | --- |
| `LABEL_TECHNICIAN_ACCESS_ISSUER` | HTTPS origin of the corporate Cloudflare Access team |
| `LABEL_TECHNICIAN_ACCESS_APP` | Dedicated technician application HTTPS origin under label.ninja |
| `LABEL_TECHNICIAN_ACCESS_AUD` | Technician application's exact audience |
| `LABEL_TECHNICIAN_ADMIN_APP` | Separate manager application HTTPS origin under label.ninja |
| `LABEL_TECHNICIAN_ADMIN_AUD` | Manager application's exact audience |

Run `npm run package:prod` and `node scripts/deploy-prod.mjs --check --technician-config /path/to/metadata.json` before an authorized production release. The deployment entry point accepts the same file via `npm run deploy:prod -- --technician-config /path/to/metadata.json`. Read back those five settings and verify the two public login metadata routes. Inspect a read-only preview using the signed-in technician’s identity.

To disable new technician operations, redeploy with a file containing `{"enabled":false}`. Withdraw an outstanding grant before disabling access if a consent is already pending. Revert the public API artifact, role policy and configuration, then the private issuer artifact and policy if necessary. The previous issuer ignores workforce consent. Existing device registrations and accepted print receipts persist.

## Assign access once

1. The technician runs `node scripts/technician.mjs identity`. Corporate sign-in runs on that workstation. Share only the returned `subjectId` with the access manager. There is no device or browser pairing code in this flow.
2. On the manager’s workstation define the exact target in a shell array, using the installation UUID from the verified managed release receipt. For the Aristotelous pilot use:

   ```sh
   target=(--group crats --store 193624 --server kds-crats-aristot-kds2-193624 --hostname crats-aristot-kds2 --installation "$INSTALLATION_ID")
   ```

3. Run `node scripts/technician.mjs assign "${target[@]}" --subject "$SUBJECT_ID" --allow-test-print` with the manager’s own authorized Label Ninja group credential delivered on standard input by its configured provider. The CLI separately performs corporate manager sign-in. Credentials stay off the command line. The technician can now use their personal sign-in for subsequent operations. A technician who already holds the group's credential may use `link` in the same manner for their own installation.
4. The default grant is for the named store and installation. The manager may deliberately use `--store-wide` for enrollment of verified installations in that store. This alternative excludes test printing. For 193624 use the default, pinned grant. To change scope, withdraw and reassign. The manager runs `withdraw` with the original target, subject and authorized group credential. A technician can `revoke` their own grant.

A new assignment is bound using a current, independently verified installation offer. Revocation and removal of the underlying group membership are rechecked atomically at dispatch. Withdrawing access stops future actions. A job that has already been accepted may be running.

## Pair the device in the background

Run the following on the technician’s workstation with the same exact target. No group credential is needed after assignment.

```sh
node scripts/technician.mjs preview "${target[@]}"
node scripts/technician.mjs connect "${target[@]}"
node scripts/technician.mjs preview "${target[@]}"
```

`available` means a valid offer exists. `requested` is a recorded consent. Wait for `online`, verify the installation, version, fresh printer inventory and exact Windows queue. On a timeout read `preview` again. An expired or changed offer must be reverified. A 403 indicates that the current person lacks the required assignment or its underlying group membership.

## Commission the Aristotelous OCOM once

Confirm the actual KDS 2 reports `OCBP-401DT`, previously mapped to USB001, and that the approved active catalog template has synchronized. Use the fixed 55 × 25 mm layout with a 1.5 mm margin, bounded fields, station at top left and order number at bottom right. The sample has no timestamp or barcode.

Run `node scripts/technician.mjs test-status "${target[@]}"` first. Continue only on `unsent`. Prepare the job file immediately before sending. This example writes a local file only:

```sh
node --input-type=module - <<'JS'
import { writeFileSync } from 'node:fs';
const job = {
  printerName: 'OCBP-401DT',
  templateCode: 'CRATS-ARISTOTELOUS-PRODUCT-55X25-R1',
  templateFingerprint: 'sha256:7ea6db083f7e7ba318dbabd826814c0e9ea18194648234fc0880e67846693011',
  fields: {
    stationName: 'Πόστο 2', orderChannel: 'Wolt', orderNumber: '#1301',
    footer: '1 από 1', subheader: 'ΔΟΚΙΜΗ - Dragon Burger',
    content: 'Χωρίς πίκλες, έξτρα τσένταρ', footerNote: ''
  },
  expiresAtUtc: new Date((Math.floor(Date.now()/1000) + 120)*1000).toISOString().replace('.000Z','Z')
};
writeFileSync('ocom-test.json', JSON.stringify(job), {mode:0o600});
JS
```

Submit once using `node scripts/technician.mjs test-print "${target[@]}" --job ocom-test.json`. Record the command ID. Check the same job with `test-status`, including after a timeout. The server fixes quantity at one and uses a durable receipt per group, store and installation. Avoid a second print through the web, Windows, or another API. Record the reported command outcome and any physical confirmation from the store separately.

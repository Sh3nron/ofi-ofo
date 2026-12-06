# android_import_photos

Browse camera photo names on a paired Android device and copy selected originals into a private gateway workspace.

- **Effect:** write (imports create workspace artifacts; browsing only lists names).
- **Scope:** a workspace target granted for `android_import_photos`. The owner sets that target's optional `photoDeviceId` to the gateway ID of an existing paired Android device. The same workspace receives the artifacts.

When adding the workspace in **Devices › Add Device**, choose the phone as its
photo source. In the JSON editor (**Settings › Advanced**), use the exact ID
listed under **Paired Android IDs**, not the ADB serial or display name. When changing a shared workspace's photo
source, use a new target ID with explicit grants, or remove the grants on that
target, save the changed binding, and grant access again explicitly.

## Browse

```json
{ "targetId": "phone-imports", "action": "browse", "limit": 20 }
```

`limit` is optional: 1–100, default 50. The tool lists supported basenames in directory order from `DCIM/Camera` on the device's primary shared storage. It skips subdirectories, symlinks and unsupported names. It returns names only, with no image bytes or metadata. `truncated` is `true` when the result limit or 256 KiB listing capture limit was reached and entries may have been omitted. There is no pagination.

```json
{
  "targetId": "phone-imports",
  "names": ["IMG_1024.jpg", "IMG_1025.PNG"],
  "truncated": false
}
```

## Import

```json
{
  "targetId": "phone-imports",
  "action": "import",
  "names": ["IMG_1024.jpg", "IMG_1025.PNG"]
}
```

Supply one to six distinct, exact basenames (case-sensitive on the device). Names may have at most 128 characters, must start with an ASCII letter, digit or underscore, and may contain only those characters plus hyphens and dots. Extensions are `.jpg`, `.jpeg` or `.png`, in any case. No other input fields are allowed for either action; the caller cannot specify a folder, serial, shell command, or output workspace.

Each photo is limited to 7 MiB. Before copying, the tool checks that the opened file is inside `DCIM/Camera` and checks its size. Before publishing, it verifies the number of bytes received and checks that the file signature matches its extension. The artifact contains the original bytes, including any photo metadata. The originals stay on the device.

```json
{
  "targetId": "phone-imports",
  "imported": [
    { "artifactId": "art_7c0db146-c42c-4729-95fd-a2170fb6b209", "name": "IMG_1024.jpg", "size": 1830254 }
  ],
  "errors": [
    { "name": "IMG_1025.PNG", "code": "unavailable", "message": "The selected camera photo is not available." }
  ]
}
```

Each selected photo appears once in `imported` or `errors`, in request order within each array. Use an `artifactId` with `local_read_artifact` on the same workspace if granted. Retrying a successful selection creates another artifact.

| Code | Meaning |
| --- | --- |
| `invalid` | Invalid call arguments. |
| `unavailable` | Missing workspace or device binding, unpaired source, unavailable folder or photo, changed transfer size, or another read or save failure. |
| `offline` | ADB reported that the paired device is unavailable, offline, or unauthorized. |
| `timeout` | An ADB operation exceeded its 15-second limit. |
| `too_large` | The photo exceeded 7 MiB or the workspace rejected it for size or quota. |
| `unsupported` | The selected file's signature did not match JPEG or PNG. |

Configuration and browse errors fail the call. Import failures after resolving the workspace and device are recorded per file, so other selections can still succeed.

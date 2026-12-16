"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  RecoveryError,
  createDriveRecoveryService,
  detachTarget,
  parseAttachResult,
  parseHdiutilInfo,
  parsePlist,
  parseUnmountedDriveVolumes,
} = require("./drive-recovery");

const IMAGE = "/Volumes/Backing/Images/Work.sparseimage";
const SCHEME = "GUID_partition_scheme";
const APFS_VOLUME = "41504653-0000-11AA-AA11-00306543ECAC";
const APFS_CONTAINER = "EF57347C-0000-11AA-AA11-00306543ECAC";

const entityXml = (device, hint, mountPoint) =>
  `<dict><key>content-hint</key><string>${hint}</string><key>dev-entry</key><string>${device}</string>${mountPoint ? `<key>mount-point</key><string>${mountPoint}</string>` : ""}</dict>`;

function entitiesXml(mountPoint) {
  return [entityXml("/dev/disk5", SCHEME), entityXml("/dev/disk5s2", "7C3457EF-0000-11AA-AA11-00306543ECAC"),
    entityXml("/dev/disk6", APFS_CONTAINER), entityXml("/dev/disk6s1", APFS_VOLUME, mountPoint)].join("");
}

const infoXml = (mountPoint, writable = true) => `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>framework</key><string>1</string><key>images</key><array><dict>
<key>image-path</key><string>${IMAGE}</string><key>image-type</key><string>sparse disk image</string><key>writeable</key><${writable}/>
<key>system-entities</key><array>${entitiesXml(mountPoint)}</array></dict></array></dict></plist>`;
const emptyInfo = `<?xml version="1.0"?><plist version="1.0"><dict><key>images</key><array/></dict></plist>`;
const attachXml = (mountPoint) => `<?xml version="1.0"?><plist version="1.0"><dict><key>system-entities</key><array>${entitiesXml(mountPoint)}</array></dict></plist>`;
const volumeInfo = `<?xml version="1.0"?><plist><dict><key>VolumeName</key><string>Work</string></dict></plist>`;

function errorWith(stdout, stderr = "") {
  const error = new Error(stderr || "failed");
  error.stdout = stdout;
  error.stderr = stderr;
  return error;
}

/** A scripted macOS: tracks whether the image is attached, how, and whether it is mounted. */
function fakeMac({ attached = true, mounted = false, verify = () => ({}), detachFails = false, attachFails = false } = {}) {
  const state = { attached, mounted, readonly: false, calls: [], verifies: 0 };
  const run = async (command, args) => {
    state.calls.push([command, ...args].join(" "));
    if (command === "hdiutil" && args[0] === "info") return { stdout: state.attached ? infoXml(state.mounted ? "/Volumes/Work" : null) : emptyInfo, stderr: "" };
    if (command === "hdiutil" && args[0] === "detach") {
      if (detachFails) throw errorWith("", "hdiutil: couldn't unmount disk5 - Resource busy");
      state.attached = false; state.mounted = false;
      return { stdout: "ejected", stderr: "" };
    }
    if (command === "hdiutil" && args[0] === "attach") {
      if (attachFails) throw errorWith("", "hdiutil: attach failed - Resource temporarily unavailable");
      state.attached = true;
      state.readonly = args.includes("-readonly");
      state.mounted = !args.includes("-nomount");
      return { stdout: attachXml(state.mounted ? "/Volumes/Work" : null), stderr: "" };
    }
    if (command === "diskutil" && args[0] === "info") return { stdout: volumeInfo, stderr: "" };
    if (command === "diskutil" && args[0] === "verifyVolume") {
      state.verifies += 1;
      const result = verify(state, args[1]);
      if (result.fail) throw errorWith(result.fail, "");
      return { stdout: "The volume appears to be OK", stderr: "" };
    }
    if (command === "diskutil" && args[0] === "repairVolume") return { stdout: "The volume was repaired successfully", stderr: "" };
    if (command === "diskutil" && args[0] === "list") return { stdout: `<?xml version="1.0"?><plist><dict><key>AllDisksAndPartitions</key><array/></dict></plist>`, stderr: "" };
    throw new Error(`unexpected command ${command} ${args.join(" ")}`);
  };
  return { state, run };
}

const finished = async (service, key) => {
  for (let i = 0; i < 200; i += 1) {
    const op = service.operation(key);
    if (op && op.state !== "running") return op;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("operation did not finish");
};
const KEY = `image:${IMAGE}`;

test("property lists with nested dictionaries, arrays and booleans parse", () => {
  const value = parsePlist(infoXml("/Volumes/Work"));
  assert.equal(value.images.length, 1);
  assert.equal(value.images[0]["image-path"], IMAGE);
  assert.equal(value.images[0].writeable, true);
  assert.equal(value.images[0]["system-entities"][3]["mount-point"], "/Volumes/Work");
  assert.deepEqual(parsePlist(emptyInfo).images, []);
  assert.equal(parsePlist(`<plist><dict><key>n</key><string>A &amp; B</string><key>c</key><integer>5</integer></dict></plist>`).n, "A & B");
  assert.throws(() => parsePlist("<plist><dict><key>x</key></plist>"), /malformed/);
});

test("an attached image is read for its devices, and the whole disk to detach is the partition scheme", () => {
  const [image] = parseHdiutilInfo(infoXml(null));
  assert.equal(image.path, IMAGE);
  assert.equal(image.entities.find((e) => e.device === "/dev/disk6s1").mountPoint, null);
  assert.equal(detachTarget(image.entities), "disk5");
  assert.deepEqual(parseAttachResult(attachXml("/Volumes/Work")).filter((e) => e.mountPoint).map((e) => e.mountPoint), ["/Volumes/Work"]);
});

test("only file system volumes of a drive that are not mounted are listed, and system helper volumes are not", () => {
  const xml = `<?xml version="1.0"?><plist><dict><key>AllDisksAndPartitions</key><array>
<dict><key>DeviceIdentifier</key><string>disk4</string><key>Partitions</key><array>
<dict><key>Content</key><string>Microsoft Reserved</string><key>DeviceIdentifier</key><string>disk4s1</string></dict>
<dict><key>Content</key><string>Microsoft Basic Data</string><key>DeviceIdentifier</key><string>disk4s2</string><key>VolumeName</key><string>Cards</string></dict>
<dict><key>Content</key><string>Microsoft Basic Data</string><key>DeviceIdentifier</key><string>disk4s3</string><key>VolumeName</key><string>Fine</string><key>MountPoint</key><string>/Volumes/Fine</string></dict>
</array></dict>
<dict><key>DeviceIdentifier</key><string>disk9</string><key>APFSVolumes</key><array>
<dict><key>DeviceIdentifier</key><string>disk9s1</string><key>VolumeName</key><string>Recovery</string></dict>
<dict><key>DeviceIdentifier</key><string>disk9s2</string><key>VolumeName</key><string>Shoot</string></dict></array></dict>
<dict><key>DeviceIdentifier</key><string>disk5</string><key>APFSVolumes</key><array><dict><key>DeviceIdentifier</key><string>disk5s1</string><key>VolumeName</key><string>Image</string></dict></array></dict>
</array></dict></plist>`;
  assert.deepEqual(parseUnmountedDriveVolumes(xml, new Set(["disk5"])).map((v) => [v.device, v.name]), [["/dev/disk4s2", "Cards"], ["/dev/disk9s2", "Shoot"]]);
});

test("scan finds an attached image with no mount and says whether the drive holding it is back", async () => {
  const mac = fakeMac();
  let service = createDriveRecoveryService(mac.run, { exists: () => true });
  let [problem] = await service.scan();
  assert.equal(problem.key, KEY);
  assert.equal(problem.name, "Work");
  assert.equal(problem.canRecover, true);
  assert.match(problem.message, /drive holding this image is connected/);

  service = createDriveRecoveryService(mac.run, { exists: () => false });
  [problem] = await service.scan();
  assert.equal(problem.canRecover, false);
  assert.match(problem.message, /not connected/);

  service = createDriveRecoveryService(mac.run, { exists: (p) => p !== IMAGE });
  [problem] = await service.scan();
  assert.equal(problem.canDetach, true);
  assert.match(problem.message, /no longer exists/);

  assert.deepEqual(await createDriveRecoveryService(fakeMac({ mounted: true }).run, { exists: () => true }).scan(), []);
});

test("recover runs the whole sequence: detach, attach read only, check, detach, attach and mount", async () => {
  const mac = fakeMac();
  const service = createDriveRecoveryService(mac.run, { exists: () => true });
  await service.start("recover", KEY);
  const op = await finished(service, KEY);
  assert.equal(op.state, "recovered");
  assert.match(op.message, /\/Volumes\/Work/);
  const writes = mac.state.calls.filter((c) => /^hdiutil (detach|attach)|^diskutil verifyVolume/.test(c));
  assert.deepEqual(writes, [
    "hdiutil detach /dev/disk5",
    `hdiutil attach -plist -readonly -nomount ${IMAGE}`,
    "diskutil verifyVolume /dev/disk6s1",
    "hdiutil detach /dev/disk5",
    `hdiutil attach -plist ${IMAGE}`,
  ]);
  assert.equal(mac.state.mounted, true);
  assert.equal(mac.state.readonly, false);
  assert.ok(op.steps.every((s) => s.state === "done"));
});

test("recover stops before any read write attach when the check finds errors, and leaves the image read only", async () => {
  const mac = fakeMac({ verify: () => ({ fail: "Error: -69845: File system verify or repair failed" }) });
  const service = createDriveRecoveryService(mac.run, { exists: () => true });
  await service.start("recover", KEY);
  const op = await finished(service, KEY);
  assert.equal(op.state, "damaged");
  assert.match(op.message, /File system verify or repair failed/);
  assert.match(op.message, /read only/);
  assert.equal(mac.state.mounted, false);
  assert.equal(mac.state.readonly, true);
  assert.ok(!mac.state.calls.some((c) => c.startsWith("diskutil repairVolume")));
});

test("check is read only and looks again from a clean attachment before blaming the data", async () => {
  // The stale attachment reports damage the first time, the clean read only attachment is fine.
  const mac = fakeMac({ verify: (state) => (state.verifies === 1 ? { fail: "failed to read container superblock" } : {}) });
  const service = createDriveRecoveryService(mac.run, { exists: () => true });
  await service.start("check", KEY);
  const op = await finished(service, KEY);
  assert.equal(op.state, "ok");
  assert.match(op.message, /stale attachment/);
  assert.equal(mac.state.mounted, false, "a check must not mount anything");
  assert.ok(!mac.state.calls.some((c) => c.startsWith("diskutil repairVolume") || /^hdiutil attach(?!.*-readonly)/.test(c)));
});

test("check reports real damage when the clean attachment fails too", async () => {
  const mac = fakeMac({ verify: () => ({ fail: "Invalid B-tree node size" }) });
  const service = createDriveRecoveryService(mac.run, { exists: () => true });
  await service.start("check", KEY);
  const op = await finished(service, KEY);
  assert.equal(op.state, "damaged");
  assert.match(op.message, /Invalid B-tree node size/);
});

test("repair needs confirmation, repairs while attached read write unmounted, checks again, then mounts", async () => {
  const mac = fakeMac();
  const service = createDriveRecoveryService(mac.run, { exists: () => true });
  await assert.rejects(service.start("repair", KEY), /needs confirm/);
  await service.start("repair", KEY, { confirm: true });
  const op = await finished(service, KEY);
  assert.equal(op.state, "recovered");
  assert.match(op.message, /Repaired and mounted/);
  const order = mac.state.calls.filter((c) => /repairVolume|verifyVolume|^hdiutil attach/.test(c));
  assert.match(order[0], /^hdiutil attach -plist -nomount/);
  assert.equal(order[1], "diskutil repairVolume /dev/disk6s1");
  assert.equal(order[2], "diskutil verifyVolume /dev/disk6s1");
});

test("a refused detach is reported as it is, never forced", async () => {
  const mac = fakeMac({ detachFails: true });
  const service = createDriveRecoveryService(mac.run, { exists: () => true });
  await service.start("recover", KEY);
  const op = await finished(service, KEY);
  assert.equal(op.state, "failed");
  assert.match(op.message, /would not detach disk5.*Resource busy/);
  assert.ok(!mac.state.calls.some((c) => /-force/.test(c)));
});

test("recovery is refused when the drive holding the image is not connected", async () => {
  const mac = fakeMac();
  const service = createDriveRecoveryService(mac.run, { exists: () => false });
  await service.start("recover", KEY);
  const op = await finished(service, KEY);
  assert.equal(op.state, "failed");
  assert.match(op.message, /not connected/);
  assert.ok(!mac.state.calls.some((c) => /^hdiutil (detach|attach)/.test(c)));
});

test("a copy job using the drive blocks recover but never blocks a read only check", async () => {
  const mac = fakeMac();
  const service = createDriveRecoveryService(mac.run, { exists: () => true });
  const beforeWrite = async () => { throw new RecoveryError("A copy job is using this drive"); };
  await assert.rejects(service.start("recover", KEY, { beforeWrite }), /copy job is using/);
  await service.start("check", KEY, { beforeWrite });
  assert.equal((await finished(service, KEY)).state, "ok");
});

test("only one operation runs at a time, and an unknown drive is a 404", async () => {
  const mac = fakeMac();
  const service = createDriveRecoveryService(mac.run, { exists: () => true });
  await service.start("check", KEY);
  await assert.rejects(service.start("check", KEY), /still running/);
  await finished(service, KEY);
  await assert.rejects(service.start("check", "image:/nope"), (e) => e.status === 404);
  await assert.rejects(service.start("explode", KEY), (e) => e.status === 400);
});

test("detach clears a stale attachment and nothing else", async () => {
  const mac = fakeMac();
  const service = createDriveRecoveryService(mac.run, { exists: (p) => p !== IMAGE });
  await service.start("detach", KEY);
  const op = await finished(service, KEY);
  assert.equal(op.state, "recovered");
  assert.equal(mac.state.attached, false);
  assert.deepEqual(mac.state.calls.filter((c) => /^hdiutil (detach|attach)/.test(c)), ["hdiutil detach /dev/disk5"]);
});

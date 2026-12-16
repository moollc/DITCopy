"use strict";

// Finds disk images and drives that macOS has attached but not mounted, checks them without writing, and brings them back.
// This is what happens when the drive holding a disk image drops out: the image stays attached, its volume is unmounted,
// and the volume never comes back by itself even after the drive returns.

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const VERIFY_TIMEOUT_MS = 30 * 60 * 1000;
const ATTACH_TIMEOUT_MS = 3 * 60 * 1000;

function run(command, args, timeout = 60000) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout || "";
        error.stderr = stderr || "";
        reject(error);
      } else resolve({ stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

// ---- property list reading. macOS prints hdiutil and diskutil results as XML property lists with nested lists.

function unescapeXml(text) {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function parsePlist(xml) {
  const source = String(xml).replace(/<\?[\s\S]*?\?>/g, "").replace(/<!DOCTYPE[\s\S]*?>/g, "").replace(/<!--[\s\S]*?-->/g, "");
  const tokens = [];
  const pattern = /<(\/?)([A-Za-z]+)[^>]*?(\/?)>|([^<]+)/g;
  let match;
  while ((match = pattern.exec(source))) {
    if (match[2]) tokens.push({ tag: match[2], close: match[1] === "/", self: match[3] === "/" });
    else if (match[4].trim() !== "") tokens.push({ text: match[4] });
  }
  let at = 0;
  const readText = () => {
    let text = "";
    if (tokens[at] && tokens[at].text !== undefined) text = tokens[at++].text;
    if (!tokens[at] || !tokens[at].close) throw new Error("malformed property list");
    at++;
    return unescapeXml(text);
  };
  const readValue = () => {
    const token = tokens[at++];
    if (!token || token.close || token.tag === undefined) throw new Error("malformed property list");
    switch (token.tag) {
      case "plist": return readValue();
      case "dict": {
        const out = {};
        if (token.self) return out;
        while (tokens[at] && !(tokens[at].close && tokens[at].tag === "dict")) {
          const keyToken = tokens[at++];
          if (keyToken.tag !== "key" || keyToken.close) throw new Error("malformed property list");
          const key = readText();
          out[key] = readValue();
        }
        at++;
        return out;
      }
      case "array": {
        const out = [];
        if (token.self) return out;
        while (tokens[at] && !(tokens[at].close && tokens[at].tag === "array")) out.push(readValue());
        at++;
        return out;
      }
      case "string": case "date": case "data": return token.self ? "" : readText();
      case "integer": case "real": return Number(readText());
      case "true": return true;
      case "false": return false;
      default: throw new Error(`unsupported property list tag ${token.tag}`);
    }
  };
  return readValue();
}

// ---- what is mountable

// Partition and content types that hold a file system a person can mount. The partition table and its helper partitions are not.
const FILESYSTEM_HINTS = new Set([
  "41504653-0000-11AA-AA11-00306543ECAC", // APFS volume
  "48465300-0000-11AA-AA11-00306543ECAC", // HFS Plus
  "EBD0A0A2-B9E5-4433-87C0-68B6B72699C7", // Microsoft basic data: exFAT, FAT and NTFS
  "Apple_HFS", "Apple_HFSX", "Windows_NTFS", "Windows_FAT_32", "DOS_FAT_32", "DOS_FAT_16", "Microsoft Basic Data",
]);
const SYSTEM_VOLUME_NAMES = new Set(["Recovery", "Preboot", "VM", "Update", "xART", "Hardware", "iSCPreboot", "EFI"]);

function isFilesystemHint(hint) {
  return FILESYSTEM_HINTS.has(String(hint || ""));
}

function wholeDiskOf(device) {
  return String(device || "").match(/disk\d+/)?.[0] || null;
}

function parseHdiutilInfo(xml) {
  const images = parsePlist(xml).images || [];
  return images.map((image) => ({
    path: image["image-path"] || "",
    type: image["image-type"] || "",
    writable: image.writeable === true,
    entities: (image["system-entities"] || []).map((entity) => ({
      device: entity["dev-entry"] || "",
      hint: entity["content-hint"] || "",
      mountPoint: entity["mount-point"] || null,
    })),
  }));
}

function parseAttachResult(xml) {
  return (parsePlist(xml)["system-entities"] || []).map((entity) => ({
    device: entity["dev-entry"] || "",
    hint: entity["content-hint"] || "",
    mountPoint: entity["mount-point"] || null,
  }));
}

/** Volumes of drives that are attached but not mounted. Disk images are handled separately, so their devices are skipped. */
function parseUnmountedDriveVolumes(xml, skipWholeDisks = new Set()) {
  const found = [];
  for (const disk of parsePlist(xml).AllDisksAndPartitions || []) {
    if (skipWholeDisks.has(disk.DeviceIdentifier)) continue;
    const children = [
      ...(disk.Partitions || []).filter((p) => isFilesystemHint(p.Content)),
      ...(disk.APFSVolumes || []),
    ];
    for (const child of children) {
      if (child.MountPoint || !child.DeviceIdentifier) continue;
      const name = child.VolumeName || "";
      if (SYSTEM_VOLUME_NAMES.has(name)) continue;
      found.push({ device: `/dev/${child.DeviceIdentifier}`, wholeDisk: wholeDiskOf(child.DeviceIdentifier), name });
    }
  }
  return found;
}

function detachTarget(entities) {
  const scheme = entities.find((e) => /partition_scheme$/i.test(e.hint));
  return wholeDiskOf((scheme || entities[0] || {}).device);
}

function lastLines(text, count = 6) {
  return String(text || "").trim().split(/\r?\n/).filter(Boolean).slice(-count).join(" ");
}

class RecoveryError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.name = "RecoveryError";
    this.status = status;
  }
}

function createDriveRecoveryService(runCommand = run, { exists = fs.existsSync, now = () => Date.now() } = {}) {
  const operations = new Map();

  async function volumeName(device) {
    try {
      const info = parsePlist((await runCommand("diskutil", ["info", "-plist", device], 20000)).stdout);
      return info.VolumeName || null;
    } catch {
      return null;
    }
  }

  async function scan() {
    const problems = [];
    const imageDisks = new Set();
    let images = [];
    try {
      images = parseHdiutilInfo((await runCommand("hdiutil", ["info", "-plist"], 20000)).stdout);
    } catch {
      images = [];
    }
    for (const image of images) {
      for (const entity of image.entities) {
        const disk = wholeDiskOf(entity.device);
        if (disk) imageDisks.add(disk);
      }
      const unmounted = image.entities.filter((e) => isFilesystemHint(e.hint) && !e.mountPoint);
      if (!unmounted.length) continue;
      const present = !!image.path && exists(image.path);
      const folderPresent = !!image.path && exists(path.dirname(image.path));
      const name = (await volumeName(unmounted[0].device)) || path.basename(image.path);
      const partly = image.entities.some((e) => isFilesystemHint(e.hint) && e.mountPoint);
      let message = "Attached but not mounted. The drive holding this image is connected.";
      if (!present && folderPresent) message = "Attached but not mounted, and the image file no longer exists. Detach it to clear it.";
      else if (!present) message = "Attached but not mounted. The drive holding this image is not connected. Reconnect it, then recover.";
      problems.push({
        key: `image:${image.path}`,
        kind: "image",
        name,
        devices: unmounted.map((e) => e.device),
        image: { path: image.path, type: image.type, writable: image.writable, backingPresent: present, folderPresent, partlyMounted: partly },
        message,
        canRecover: present,
        canDetach: !partly,
      });
    }
    try {
      const listing = (await runCommand("diskutil", ["list", "-plist", "external"], 30000)).stdout;
      for (const volume of parseUnmountedDriveVolumes(listing, imageDisks)) {
        problems.push({
          key: `drive:${volume.device}`,
          kind: "drive",
          name: volume.name || volume.device,
          devices: [volume.device],
          image: null,
          message: "The drive is attached but this volume is not mounted.",
          canRecover: true,
        });
      }
    } catch {
      /* a drive list that cannot be read is not a reason to hide the image problems */
    }
    return problems;
  }

  // ---- steps and operations

  function newOperation(key, action) {
    const op = { key, action, state: "running", steps: [], message: "", result: null, startedAt: now(), finishedAt: null };
    operations.set(key, op);
    return op;
  }
  function step(op, text) {
    const entry = { text, state: "running" };
    op.steps.push(entry);
    return (state = "done", replacement) => {
      entry.state = state;
      if (replacement) entry.text = replacement;
    };
  }
  function finish(op, state, message, result = null) {
    op.state = state;
    op.message = message;
    op.result = result;
    op.finishedAt = now();
  }

  async function verifyDevices(devices, op, label) {
    const failures = [];
    for (const device of devices) {
      const done = step(op, `${label} ${device}, read only`);
      try {
        await runCommand("diskutil", ["verifyVolume", device], VERIFY_TIMEOUT_MS);
        done("done", `${label} ${device}: no errors found`);
      } catch (error) {
        const detail = lastLines(error.stdout || error.stderr || error.message);
        done("failed", `${label} ${device}: ${detail || "could not be checked"}`);
        failures.push({ device, detail });
      }
    }
    return failures;
  }

  async function attach(problem, op, { readonly, mount }) {
    const mode = `${readonly ? "read only" : "read write"}${mount ? " and mount" : ", not mounted"}`;
    const done = step(op, `Attaching the image ${mode}`);
    const args = ["attach", "-plist"];
    if (readonly) args.push("-readonly");
    if (!mount) args.push("-nomount");
    args.push(problem.image.path);
    try {
      const entities = parseAttachResult((await runCommand("hdiutil", args, ATTACH_TIMEOUT_MS)).stdout);
      done();
      return entities;
    } catch (error) {
      done("failed");
      throw new RecoveryError(`macOS could not attach the image: ${lastLines(error.stderr || error.stdout || error.message)}`);
    }
  }

  async function detach(problem, op) {
    const current = (await currentEntities(problem)) || [];
    const target = detachTarget(current.length ? current : problem.devices.map((device) => ({ device, hint: "" })));
    if (!target) throw new RecoveryError("could not tell which disk to detach");
    const done = step(op, `Detaching the stale attachment ${target}`);
    try {
      await runCommand("hdiutil", ["detach", `/dev/${target}`], 60000);
      done();
    } catch (error) {
      done("failed");
      // No forced detach: something may still be using it, and forcing could lose data.
      throw new RecoveryError(`macOS would not detach ${target}: ${lastLines(error.stderr || error.stdout || error.message)}`);
    }
  }

  async function currentEntities(problem) {
    try {
      const images = parseHdiutilInfo((await runCommand("hdiutil", ["info", "-plist"], 20000)).stdout);
      return images.find((i) => i.path === problem.image.path)?.entities || null;
    } catch {
      return null;
    }
  }

  const mountables = (entities) => entities.filter((e) => isFilesystemHint(e.hint)).map((e) => e.device);

  function requireImageBacking(problem) {
    if (problem.kind === "image" && !problem.image.backingPresent) {
      throw new RecoveryError(`The drive holding ${path.basename(problem.image.path)} is not connected. Reconnect it first.`);
    }
  }

  // ---- the actions. Each returns after starting, the page reads progress from operation().

  async function checkImage(problem, op) {
    requireImageBacking(problem);
    let failures = await verifyDevices(problem.devices, op, "Checking");
    if (!failures.length) return finish(op, "ok", "No errors found. It is safe to mount.");
    if (problem.image.partlyMounted) {
      return finish(op, "damaged", `Errors found: ${failures[0].detail}`);
    }
    // After the backing drive drops, the attached copy can be stale and report damage that is not there. Look again from a clean
    // read only attachment before saying anything about the data.
    const note = step(op, "The first check failed. That is often a stale attachment, so attaching again read only and checking once more");
    note("done");
    await detach(problem, op);
    const entities = await attach(problem, op, { readonly: true, mount: false });
    failures = await verifyDevices(mountables(entities), op, "Checking");
    if (!failures.length) return finish(op, "ok", "No errors found after attaching again. The first error came from the stale attachment, not from the data.");
    return finish(op, "damaged", `Errors found: ${failures[0].detail}. Do not use it until it is repaired.`);
  }

  async function checkDrive(problem, op) {
    const failures = await verifyDevices(problem.devices, op, "Checking");
    if (!failures.length) return finish(op, "ok", "No errors found. It is safe to mount.");
    return finish(op, "damaged", `Errors found: ${failures[0].detail}. Do not use it until it is repaired.`);
  }

  async function recoverImage(problem, op) {
    requireImageBacking(problem);
    let devices = problem.devices;
    if (!problem.image.partlyMounted) {
      await detach(problem, op);
      const entities = await attach(problem, op, { readonly: true, mount: false });
      devices = mountables(entities);
    }
    const failures = await verifyDevices(devices, op, "Checking");
    if (failures.length) {
      return finish(op, "damaged", `Errors found: ${failures[0].detail}. The image is left attached read only and was not mounted. Repair is a separate step.`);
    }
    if (problem.image.partlyMounted) return mountDevices(devices, op);
    await detach(problem, op);
    const attached = await attach(problem, op, { readonly: !problem.image.writable, mount: true });
    const mounts = attached.filter((e) => e.mountPoint).map((e) => e.mountPoint);
    if (!mounts.length) return finish(op, "failed", "The image attached but macOS did not mount it. Try Recover again, or open Disk Utility.");
    return finish(op, "recovered", `Mounted at ${mounts.join(", ")}`, { mountPoints: mounts });
  }

  async function mountDevices(devices, op) {
    const mounts = [];
    for (const device of devices) {
      const done = step(op, `Mounting ${device}`);
      try {
        const out = await runCommand("diskutil", ["mount", device], 60000);
        done();
        const at = String(out.stdout).match(/mounted on (.+?)\s*$/m);
        mounts.push(at ? at[1] : device);
      } catch (error) {
        done("failed");
        return finish(op, "failed", `macOS would not mount ${device}: ${lastLines(error.stderr || error.stdout || error.message)}`);
      }
    }
    return finish(op, "recovered", `Mounted ${mounts.join(", ")}`, { mountPoints: mounts });
  }

  async function recoverDrive(problem, op) {
    const failures = await verifyDevices(problem.devices, op, "Checking");
    if (failures.length) return finish(op, "damaged", `Errors found: ${failures[0].detail}. It was not mounted. Repair is a separate step.`);
    return mountDevices(problem.devices, op);
  }

  async function repairImage(problem, op) {
    requireImageBacking(problem);
    if (!problem.image.writable) throw new RecoveryError("This image is read only, so it cannot be repaired.");
    if (problem.image.partlyMounted) throw new RecoveryError("Part of this image is mounted. Eject it first, then repair.");
    await detach(problem, op);
    const entities = await attach(problem, op, { readonly: false, mount: false });
    for (const device of mountables(entities)) {
      const done = step(op, `Repairing ${device}`);
      try {
        await runCommand("diskutil", ["repairVolume", device], VERIFY_TIMEOUT_MS);
        done();
      } catch (error) {
        done("failed");
        return finish(op, "failed", `Repair did not finish: ${lastLines(error.stdout || error.stderr || error.message)}`);
      }
    }
    const failures = await verifyDevices(mountables(entities), op, "Checking again");
    if (failures.length) return finish(op, "damaged", `Errors remain after repair: ${failures[0].detail}`);
    await detach(problem, op);
    const attached = await attach(problem, op, { readonly: false, mount: true });
    const mounts = attached.filter((e) => e.mountPoint).map((e) => e.mountPoint);
    if (!mounts.length) return finish(op, "failed", "Repaired, but macOS did not mount it.");
    return finish(op, "recovered", `Repaired and mounted at ${mounts.join(", ")}`, { mountPoints: mounts });
  }

  async function repairDrive(problem, op) {
    for (const device of problem.devices) {
      const done = step(op, `Repairing ${device}`);
      try {
        await runCommand("diskutil", ["repairVolume", device], VERIFY_TIMEOUT_MS);
        done();
      } catch (error) {
        done("failed");
        return finish(op, "failed", `Repair did not finish: ${lastLines(error.stdout || error.stderr || error.message)}`);
      }
    }
    const failures = await verifyDevices(problem.devices, op, "Checking again");
    if (failures.length) return finish(op, "damaged", `Errors remain after repair: ${failures[0].detail}`);
    return mountDevices(problem.devices, op);
  }

  async function detachOnly(problem, op) {
    if (problem.kind !== "image") throw new RecoveryError("Only disk images can be detached here. Use Eject for a drive.");
    if (problem.image.partlyMounted) throw new RecoveryError("Part of this image is mounted. Eject it instead.");
    await detach(problem, op);
    finish(op, "recovered", "Detached. The stale attachment is cleared.");
  }

  const ACTIONS = {
    detach: { image: detachOnly, drive: detachOnly },
    check: { image: checkImage, drive: checkDrive },
    recover: { image: recoverImage, drive: recoverDrive },
    repair: { image: repairImage, drive: repairDrive },
  };

  /**
   * action: check (writes nothing), recover (check, then mount), detach (clears a stale attachment), repair (changes the file system, needs confirm).
   * beforeWrite runs for recover and repair so the server can refuse while a copy is using the drive.
   */
  async function start(action, key, { confirm = false, beforeWrite } = {}) {
    if (!ACTIONS[action]) throw new RecoveryError("unknown action", 400);
    if (action === "repair" && confirm !== true) throw new RecoveryError("repair changes the file system and needs confirm: true", 400);
    for (const op of operations.values()) {
      if (op.state === "running") throw new RecoveryError("Another drive check is still running. Wait for it to finish.");
    }
    const problem = (await scan()).find((p) => p.key === key);
    if (!problem) throw new RecoveryError("That drive is no longer in the problem list. It may already be fixed.", 404);
    if (action !== "check" && beforeWrite) await beforeWrite(problem);
    const op = newOperation(key, action);
    ACTIONS[action][problem.kind](problem, op).catch((error) => {
      if (op.state === "running") finish(op, "failed", error.message || String(error));
    });
    return op;
  }

  const operation = (key) => operations.get(key) || null;
  const snapshot = () => [...operations.values()];

  return { operation, scan, snapshot, start };
}

module.exports = {
  RecoveryError,
  createDriveRecoveryService,
  detachTarget,
  isFilesystemHint,
  parseAttachResult,
  parseHdiutilInfo,
  parsePlist,
  parseUnmountedDriveVolumes,
  wholeDiskOf,
};

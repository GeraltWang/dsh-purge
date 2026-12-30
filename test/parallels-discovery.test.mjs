import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  discoverParallelsKali,
  parseParallelsHosts,
  parseParallelsLeases,
  parseParallelsVmConfig,
  parsePrlctlList,
  resetParallelsDiscoveryCache,
} from "../lib/redteam/parallels.js";
import { resetKaliRemoteCache, resetPreferredShimPath } from "../lib/redteam/kali-remote.js";
import {
  envAdaptStatus,
  savePlatformConfig,
} from "../lib/redteam/platform-config.js";

const NOW = Date.UTC(2026, 11, 15, 6, 20, 0);

function vmXml({ name, uuid, mac }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ParallelsVirtualMachine>
  <Identification><VmUuid>${uuid}</VmUuid><VmName>${name}</VmName></Identification>
  <Settings>
    <General><OsType>9</OsType><VmDescription></VmDescription></General>
    <Hardware>
      <NetworkAdapter id="0"><MAC>${mac}</MAC></NetworkAdapter>
    </Hardware>
  </Settings>
</ParallelsVirtualMachine>`;
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "purge-parallels-"));
  const vms = join(root, "vms");
  const kali = join(vms, "Kali Linux.pvm");
  const windows = join(vms, "Windows 11.pvm");
  mkdirSync(kali, { recursive: true });
  mkdirSync(windows, { recursive: true });
  writeFileSync(join(kali, "config.pvs"), vmXml({
    name: "Kali Linux",
    uuid: "{kali-uuid}",
    mac: "001C42EC5216",
  }));
  writeFileSync(join(windows, "config.pvs"), vmXml({
    name: "Windows 11",
    uuid: "{windows-uuid}",
    mac: "001C42304310",
  }));
  const lease = join(root, "parallels_dhcp_leases");
  writeFileSync(lease, [
    "[vnic0]",
    `10.211.55.4="${Math.floor(NOW / 1000) + 900},1800,001c42ec5216,01001c42ec5216"`,
    `10.211.55.3="${Math.floor(NOW / 1000) - 900},1800,001c42304310,01001c42304310"`,
    "",
  ].join("\n"));
  return { root, vms, kali, windows, lease };
}

test("parses Parallels VM identity, NIC MAC and Kali hints", () => {
  const vm = parseParallelsVmConfig(vmXml({
    name: "Lab &amp; Kali",
    uuid: "{vm-1}",
    mac: "001C42EC5216",
  }), "/Users/me/Parallels/Kali Linux.pvm");
  assert.equal(vm.name, "Lab & Kali");
  assert.equal(vm.uuid, "{vm-1}");
  assert.deepEqual(vm.macs, ["001c42ec5216"]);
  assert.equal(vm.isKali, true);
});

test("parses active and expired Parallels DHCP leases", () => {
  const leases = parseParallelsLeases([
    "[vnic0]",
    `10.211.55.4="${Math.floor(NOW / 1000) + 900},1800,001c42ec5216,01001c42ec5216"`,
    `10.211.55.3="${Math.floor(NOW / 1000) - 900},1800,001c42304310,01001c42304310"`,
  ].join("\n"), NOW);
  assert.equal(leases.length, 2);
  assert.equal(leases[0].ip, "10.211.55.4");
  assert.equal(leases[0].mac, "001c42ec5216");
  assert.equal(leases[0].active, true);
  assert.equal(leases[1].active, false);
});

test("parses prlctl JSON even when warnings precede the array", () => {
  const rows = parsePrlctlList('warning line\n[{"uuid":"{U}","name":"Kali Linux","status":"running","ip_configured":"10.211.55.9"}]\n');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "running");
  assert.deepEqual(rows[0].ips, ["10.211.55.9"]);
});

test("discovers a running Kali VM from an active lease and ping probe", (t) => {
  resetParallelsDiscoveryCache();
  const fx = makeFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const result = discoverParallelsKali({
    platform: "darwin",
    vmRoots: [fx.vms],
    leaseFile: fx.lease,
    prlctl: false,
    cache: false,
    now: NOW,
    run(command, args) {
      if (command === "ping") {
        if (args.at(-1) === "10.211.55.4") return "1 packets received";
        throw new Error("no reply");
      }
      throw new Error("unexpected command");
    },
  });
  assert.equal(result.supported, true);
  assert.equal(result.kaliVm.name, "Kali Linux");
  assert.equal(result.kaliVm.ip, "10.211.55.4");
  assert.equal(result.kaliVm.source, "lease");
  assert.equal(result.kaliVm.state, "running");
  assert.equal(result.kaliVm.confirmed, true);
});

test("parses Parallels prl_hostonly entries from /etc/hosts", () => {
  const entries = parseParallelsHosts([
    "127.0.0.1\tlocalhost",
    "10.211.55.4\tkali-linux.shared kali-linux #prl_hostonly shared",
    "10.211.55.9\twin11 #prl_hostonly shared",
  ].join("\n"));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].ip, "10.211.55.4");
  assert.deepEqual(entries[0].names, ["kali-linux.shared", "kali-linux"]);
  assert.equal(entries[0].prlHostonly, true);
});

test("falls back to an expired lease address when it is still reachable", (t) => {
  resetParallelsDiscoveryCache();
  const fx = makeFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  // 用过期租约模拟 Parallels 停更租约文件但 Kali 仍在同一地址的场景。
  writeFileSync(fx.lease, [
    "[vnic0]",
    `10.211.55.4="${Math.floor(NOW / 1000) - 3600},1800,001c42ec5216,01001c42ec5216"`,
    "",
  ].join("\n"));
  const result = discoverParallelsKali({
    platform: "darwin",
    vmRoots: [fx.vms],
    leaseFile: fx.lease,
    hostsFile: "",
    prlctl: false,
    cache: false,
    now: NOW,
    run(command, args) {
      if (command === "ping" && args.at(-1) === "10.211.55.4") return "1 packets received";
      throw new Error("no reply");
    },
  });
  assert.equal(result.kaliVm.ip, "10.211.55.4");
  assert.equal(result.kaliVm.source, "stale-lease");
  assert.equal(result.kaliVm.confirmed, true);
});

test("falls back to a /etc/hosts Kali entry when the lease file is stale", (t) => {
  resetParallelsDiscoveryCache();
  const fx = makeFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  writeFileSync(fx.lease, "");
  const hosts = join(fx.root, "hosts");
  writeFileSync(hosts, "10.211.55.4\tkali-linux.shared kali-linux #prl_hostonly shared\n");
  const result = discoverParallelsKali({
    platform: "darwin",
    vmRoots: [fx.vms],
    leaseFile: fx.lease,
    hostsFile: hosts,
    prlctl: false,
    cache: false,
    now: NOW,
    run(command, args) {
      if (command === "ping" && args.at(-1) === "10.211.55.4") return "ok";
      throw new Error("no reply");
    },
  });
  assert.equal(result.kaliVm.ip, "10.211.55.4");
  assert.equal(result.kaliVm.source, "hosts");
  assert.equal(result.kaliVm.confirmed, true);
});

test("a stale lease address that is unreachable does not confirm the VM", (t) => {
  resetParallelsDiscoveryCache();
  const fx = makeFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  writeFileSync(fx.lease, [
    "[vnic0]",
    `10.211.55.4="${Math.floor(NOW / 1000) - 3600},1800,001c42ec5216,01001c42ec5216"`,
    "",
  ].join("\n"));
  const result = discoverParallelsKali({
    platform: "darwin",
    vmRoots: [fx.vms],
    leaseFile: fx.lease,
    hostsFile: "",
    prlctl: false,
    cache: false,
    now: NOW,
    run() {
      throw new Error("no reply");
    },
  });
  assert.equal(result.kaliVm.ip, "10.211.55.4");
  assert.equal(result.kaliVm.confirmed, false);
  assert.equal(result.kaliVm.running, false);
});

test("uses a running prlctl VM address when no lease is available", (t) => {
  resetParallelsDiscoveryCache();
  const fx = makeFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const result = discoverParallelsKali({
    platform: "darwin",
    vmRoots: [fx.vms],
    leaseFile: "",
    prlctl: "/fixture/prlctl",
    skipPing: true,
    cache: false,
    now: NOW,
    run(command) {
      if (command === "/fixture/prlctl") {
        return JSON.stringify([{
          uuid: "{KALI-UUID}",
          name: "Kali Linux",
          status: "running",
          ip_configured: "10.211.55.9",
        }]);
      }
      throw new Error("unexpected command");
    },
  });
  assert.equal(result.kaliVm.ip, "10.211.55.9");
  assert.equal(result.kaliVm.source, "prlctl");
  assert.equal(result.kaliVm.confirmed, true);
});

test("redteam environment adaptation prefers tools from the running Kali VM", (t) => {
  resetParallelsDiscoveryCache();
  resetKaliRemoteCache();
  const fx = makeFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  mkdirSync(join(fx.root, "toolkit"), { recursive: true });
  writeFileSync(join(fx.root, "toolkit", "nmap"), "#!/bin/sh\n");
  const status = envAdaptStatus(fx.root, {
    applyPath: false,
    parallels: {
      platform: "darwin",
      vmRoots: [fx.vms],
      leaseFile: fx.lease,
      prlctl: false,
      cache: false,
      now: NOW,
      run(command, args) {
        if (command === "ping" && args.at(-1) === "10.211.55.4") return "ok";
        throw new Error("no reply");
      },
    },
    kaliRemoteRun(command, args, options) {
      assert.equal(command, "ssh");
      assert.ok(args.includes("10.211.55.4"));
      assert.match(options.input, /nmap\|0\|/);
      return "nmap|nmap|/usr/bin/nmap\nnuclei|nuclei|/usr/bin/nuclei\nimpacket-psexec|impacket-psexec|/usr/bin/impacket-psexec\n";
    },
  });
  t.after(() => rmSync(status.tooling.remote.shimDir, { recursive: true, force: true }));
  assert.equal(status.ready, true);
  assert.equal(status.reason, "parallels-kali");
  assert.equal(status.parallelsKali.name, "Kali Linux");
  assert.equal(status.tooling.preferred, "parallels-kali");
  assert.equal(status.tooling.remote.active, true);
  assert.equal(status.tooling.remote.count, 2);
  assert.deepEqual(status.tooling.remote.extraIds, ["impacket-psexec"]);
  assert.equal(status.tooling.remote.totalCount, 3);
  assert.equal(status.found, 2);
  assert.equal(existsSync(join(status.tooling.remote.shimDir, "impacket-psexec")), true);
  const nmap = status.tooling.items.find((item) => item.id === "nmap");
  assert.equal(nmap.source, "parallels-kali");
  assert.equal(nmap.remotePath, "/usr/bin/nmap");
  assert.match(nmap.path, /parallels-kali[\\/]bin[\\/]nmap$/);
  assert.match(status.message, /10\.211\.55\.4/);
  assert.match(status.message, /Kali 内找到 2\/15/);
});

test("falls back to local tools when SSH probing the VM fails", (t) => {
  resetParallelsDiscoveryCache();
  resetKaliRemoteCache();
  const fx = makeFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  mkdirSync(join(fx.root, "toolkit"), { recursive: true });
  writeFileSync(join(fx.root, "toolkit", "nmap"), "#!/bin/sh\n");
  const status = envAdaptStatus(fx.root, {
    applyPath: false,
    parallels: {
      platform: "darwin",
      vmRoots: [fx.vms],
      leaseFile: fx.lease,
      prlctl: false,
      cache: false,
      now: NOW,
      run(command, args) {
        if (command === "ping" && args.at(-1) === "10.211.55.4") return "ok";
        throw new Error("no reply");
      },
    },
    kaliRemoteRun() {
      throw new Error("Permission denied (publickey)");
    },
  });
  assert.equal(status.ready, false);
  assert.equal(status.tooling.preferred, "local");
  assert.equal(status.tooling.remote.ok, false);
  assert.ok(status.tooling.items.find((item) => item.id === "nmap").path.endsWith("/toolkit/nmap"));
  assert.match(status.message, /无法通过 SSH 探测或调用/);
});

test("Parallels discovery is macOS-only", () => {
  const result = discoverParallelsKali({ platform: "linux", cache: false });
  assert.equal(result.supported, false);
  assert.equal(result.kaliVm, null);
});

test("repeated refresh keeps remote shims out of the local tool count", (t) => {
  resetParallelsDiscoveryCache();
  resetKaliRemoteCache();
  const originalPath = process.env.PATH;
  const fx = makeFixture();
  t.after(() => {
    resetPreferredShimPath();
    process.env.PATH = originalPath;
    rmSync(fx.root, { recursive: true, force: true });
  });
  mkdirSync(join(fx.root, "toolkit"), { recursive: true });
  writeFileSync(join(fx.root, "toolkit", "nmap"), "#!/bin/sh\n");
  const options = {
    parallels: {
      platform: "darwin",
      vmRoots: [fx.vms],
      leaseFile: fx.lease,
      prlctl: false,
      cache: false,
      now: NOW,
      run(command, args) {
        if (command === "ping" && args.at(-1) === "10.211.55.4") return "ok";
        throw new Error("no reply");
      },
    },
    kaliRemoteRun() {
      return "nmap|nmap|/usr/bin/nmap\nnuclei|nuclei|/usr/bin/nuclei\n";
    },
  };
  const first = envAdaptStatus(fx.root, options);
  const second = envAdaptStatus(fx.root, options);
  assert.equal(first.tooling.local.filter((item) => item.path).length, 1);
  assert.equal(second.tooling.local.filter((item) => item.path).length, 1);
  assert.equal(second.tooling.preferred, "parallels-kali");
  assert.equal(second.tooling.remote.count, 2);
  assert.equal(second.found, 2);
});

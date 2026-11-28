// The parent only forwards fixed-format worker reports, never raw diagnostics.
// Verify the observed report sequence independently of the subprocess exit code.
function createReportVerifier() {
  const passed = new Set();
  let ready = false;
  let total = false;
  let failed = false;
  return {
    accept(line) {
      if (!/^IT (PASS|FAIL|TOTAL|READY|INFO) [a-zA-Z0-9 ._:/()-]+$/.test(line))
        return false;
      if (line.startsWith("IT READY ")) {
        if (ready || total || line !== "IT READY real Prisma worker")
          failed = true;
        ready = true;
      } else if (line.startsWith("IT FAIL ")) {
        failed = true;
      } else if (line.startsWith("IT PASS ")) {
        const name = line.slice("IT PASS ".length);
        if (!ready || total || passed.has(name)) failed = true;
        passed.add(name);
      } else if (line.startsWith("IT TOTAL ")) {
        const match = line.match(/^IT TOTAL (\d+)\/(\d+) passed$/);
        if (
          total ||
          !ready ||
          !match ||
          passed.size === 0 ||
          Number(match[1]) !== passed.size ||
          match[1] !== match[2]
        )
          failed = true;
        total = true;
      }
      return true;
    },
    complete() {
      return ready && total && !failed;
    },
  };
}

module.exports = { createReportVerifier };

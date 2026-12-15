// One source of truth for the mandatory isolated live workers and their totals.
const discordGroups = Object.freeze({
  core: 15,
  lifecycle: 12,
  presentation: 18,
  applications: 12,
});

function selectDiscordGroups(args) {
  if (args.length === 1 && args[0] === "--discord")
    return Object.keys(discordGroups);
  // Targeted diagnosis only. The normal command always runs every group.
  if (args.length === 2 && args[0] === "--discord") {
    const match = /^--group=([a-z]+)$/.exec(args[1]);
    if (match && Object.hasOwn(discordGroups, match[1])) return [match[1]];
  }
  throw new Error("Invalid Discord integration group selection");
}

module.exports = { discordGroups, selectDiscordGroups };

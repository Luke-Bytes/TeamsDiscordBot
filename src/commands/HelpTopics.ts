// Read-only task guidance. HelpCommand filters each path against the registry.
export const HELP_TOPICS: {
  id: string;
  label: string;
  intro: string;
  organiser?: boolean;
  steps: [string, string][];
}[] = [
  {
    id: "start",
    label: "Getting started",
    intro:
      "Choose a task below. Some actions require the server, a particular channel or a live game.",
    steps: [
      ["website", "Open the community website."],
      [
        "ask",
        "Ask Navi a question about Friendly Wars. It cannot perform actions for you.",
      ],
    ],
  },
  {
    id: "play",
    label: "Join and play a Friendly War",
    intro:
      "Wait for a game announcement, then register in the registration channel.",
    steps: [
      [
        "register",
        "Register for the current game; provide your Minecraft name if not linked.",
      ],
      [
        "registered",
        "Check the roster and open the current game panel when available.",
      ],
      ["team list", "Check your team and follow your captain into voice."],
      [
        "spectate",
        "Choose request and a captain or clan leader if you want to watch instead.",
      ],
    ],
  },
  {
    id: "events",
    label: "Events and applications",
    intro: "Standalone events are separate from Friendly Wars.",
    steps: [
      ["sign up", "Open an event application or use its signup post."],
      ["sign view", "Review your own application."],
      ["sign edit", "Update your application when editing is available."],
    ],
  },
  {
    id: "profile",
    label: "Profiles and statistics",
    intro: "Start with a player profile and follow its available navigation.",
    steps: [
      ["profile", "Open your profile or look up another player."],
      ["profilecreate", "Edit your own profile."],
      ["leaderboards", "Explore rankings; use season and metric options."],
      ["name history", "Look up saved Minecraft name history."],
    ],
  },
  {
    id: "voice",
    label: "Temporary voice channels",
    intro:
      "Manage your own temporary room without remembering every room command.",
    steps: [
      [
        "vc manage",
        "Open creation or your existing room controls in the bot commands channel.",
      ],
    ],
  },
  {
    id: "organise",
    label: "Organise games and events",
    organiser: true,
    intro:
      "Check current state before each step. Use the organiser reference for exact recovery and repair commands.",
    steps: [
      ["announce start", "Preview and confirm a Friendly War announcement."],
      ["team generate", "Prepare teams for the current Friendly War."],
      ["event manage", "Open the standalone event management panel."],
      ["event-game announce", "Schedule a standalone event match."],
      ["modcheck", "Open a private player review."],
    ],
  },
];

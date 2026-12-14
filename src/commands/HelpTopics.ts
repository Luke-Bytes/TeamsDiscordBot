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
      "Choose what you want to do in the menu. Friendly Wars, standalone event applications and individual event matches are different activities. Some actions need the server, a specific channel or a live game.",
    steps: [
      ["website", "Open the community website."],
      [
        "register",
        "Join an announced Friendly War from its registration channel; see the identity topic if not linked.",
      ],
      [
        "sign up",
        "Apply separately for a standalone event in its sign-up channel.",
      ],
      [
        "ask",
        "Ask Navi how something works. It cannot perform actions for you.",
      ],
    ],
  },
  {
    id: "identity",
    label: "Link or correct my Minecraft account",
    intro:
      "Your Discord player has one linked Minecraft account across games and events. A new username on the same account is not a new link. Contact an organiser if the wrong account is linked.",
    steps: [
      [
        "register",
        "In the registration channel during an announced Friendly War, supply ingamename the first time; otherwise reuse your link.",
      ],
      [
        "sign up",
        "In an event sign-up channel, supply minecraft-username if you are not already linked.",
      ],
      [
        "igns",
        "Check stored Minecraft account associations. Leaving a game or event does not unlink you.",
      ],
    ],
  },
  {
    id: "play",
    label: "Join and play a Friendly War",
    intro:
      "Wait for a game announcement, then register in the registration channel. Late registration does not guarantee a team place.",
    steps: [
      [
        "register",
        "Register for the current game; provide your Minecraft name if not linked.",
      ],
      [
        "registered",
        "Check the roster and open Game Status & Actions from the response or current feed.",
      ],
      ["team list", "Check your team and follow your captain into voice."],
      [
        "mvp vote",
        "When voting opens, choose an eligible teammate in your own team chat (player option).",
      ],
      [
        "unregister",
        "Leave the current roster in the registration channel if you cannot play.",
      ],
      [
        "spectate",
        "Use action:request with an eligible captain or clan leader to ask to watch instead.",
      ],
    ],
  },
  {
    id: "captain",
    label: "Prepare as a captain",
    intro:
      "Use the current game panel and your team chat. Captain actions require the current team's captain and the appropriate game stage.",
    steps: [
      [
        "captainnominate",
        "Volunteer while registered before the game starts; organisers appoint captains.",
      ],
      [
        "registered",
        "Open Game Status & Actions for the available captain controls.",
      ],
      [
        "plan make",
        "Prepare a team plan in team chat; slash options bunker, gold and farmer are required.",
      ],
      [
        "class ban",
        "Choose an allowed class (class option) during your ban window; delayed bans may be hidden.",
      ],
      ["missing", "Check your team's voice attendance in team chat."],
      ["need", "Request an unassigned replacement after team picking."],
    ],
  },
  {
    id: "events",
    label: "Apply for or manage my event application",
    intro:
      "Standalone event applications are separate from Friendly Wars and individual event match reactions. Use the event sign-up channel; your questionnaire answers remain private.",
    steps: [
      [
        "sign up",
        "Open the application or use its signup post, answer the questions and submit the reviewed form.",
      ],
      ["sign view", "Privately review your own answers and status."],
      [
        "sign edit",
        "Update an active application before the event finishes; reopen the form if it expires.",
      ],
      [
        "sign withdraw",
        "Withdraw if you cannot attend. Reapplying joins the end of the queue.",
      ],
    ],
  },
  {
    id: "reserves",
    label: "Event reserves and promotion",
    intro:
      "Regular places depend on capacity and deadline. If regular admission is closed or full, applications can still join reserves until the event finishes. Withdrawals promote the earliest reserve; editing preserves queue position.",
    steps: [
      [
        "sign view",
        "Check whether you are confirmed or on the reserve list. Only confirmed entrants receive the participant role.",
      ],
      [
        "sign edit",
        "Keep your answers up to date without submitting a duplicate application.",
      ],
    ],
  },
  {
    id: "event-match",
    label: "Play a standalone event match",
    intro:
      "If you are a confirmed playing member of an invited event team, react with ✅ on the match announcement in your team channel; remove it if unavailable. After roster lock, new reactions volunteer as substitutes and removing a reaction does not remove a locked starter. Ask your organiser to arrange changes.",
    steps: [
      [
        "sign view",
        "Check your event application status separately from match availability.",
      ],
      [
        "missing",
        "In the event team or side text channel, check locked starters' voice attendance when authorised.",
      ],
    ],
  },
  {
    id: "profile",
    label: "Profiles, stats, history and rankings",
    intro: "Start with a player profile and follow its available navigation.",
    steps: [
      [
        "profile",
        "Open your own profile or use name to look up another player. Choose Explore player for available stats, history and ranking actions.",
      ],
      ["profilecreate", "Edit your own profile in bot commands or a bot DM."],
      [
        "stats",
        "Review player statistics; optionally select a player or season.",
      ],
      ["history", "Browse saved match history by player and season."],
      [
        "leaderboards",
        "Explore rankings; use the season option to change the period.",
      ],
      [
        "name history",
        "Look up recorded Minecraft name history using username.",
      ],
    ],
  },
  {
    id: "voice",
    label: "Temporary voice channels",
    intro:
      "In the bot commands channel, create or manage your own temporary room. It is separate from game team and event side rooms.",
    steps: [
      [
        "vc manage",
        "Open creation or your existing room; use member selection, lock/unlock, capacity and delete controls. Reopen here if a private view expires.",
      ],
      [
        "vc create",
        "Direct shortcut: supply name, optionally private, user-limit or auto-lock-minutes.",
      ],
      [
        "vc info",
        "Check room ownership, settings and expiry before making changes.",
      ],
      ["vc delete", "Remove your room when finished."],
    ],
  },
  {
    id: "scenario",
    label: "Find or reopen private scenario prompts",
    intro:
      "Scenario actions belong to the current Friendly War. Do not share private prompts or answers in public chat.",
    steps: [
      [
        "game scenario guide",
        "Browse scenario rules and find the relevant entry point.",
      ],
      [
        "game scenario open",
        "Reopen your own eligible, still-active prompt if you missed a DM or the private view closed. An ended stage cannot be reopened.",
      ],
      [
        "game scenario report-class",
        "Report your class when the current scenario requests it.",
      ],
    ],
  },
  {
    id: "organise",
    label: "Organise a Friendly War",
    organiser: true,
    intro:
      "Check current state before each step. Use the current game panel for available actions; ending gameplay and saving the result are separate.",
    steps: [
      [
        "announce start",
        "Supply when, modifiers, banned_classes, map, organiser and host; review and confirm the announcement.",
      ],
      ["registered", "Open Game Status & Actions from the roster or feed."],
      [
        "team generate",
        "Select method, then review and confirm the proposed teams or complete picking.",
      ],
      ["game start", "Start the prepared game and move players to team voice."],
      ["game end", "End gameplay and open the end-of-game workflow."],
      ["winner set", "Choose team and confirm the winner before finalising."],
      [
        "game shutdown",
        "Wait for MVP voting, then finalise the ended game with its confirmed winner.",
      ],
    ],
  },
  {
    id: "organise-event",
    label: "Organise standalone events",
    organiser: true,
    intro:
      "Use the private event panel to manage applications, teams and drafts. Keep private answers and exports restricted.",
    steps: [
      [
        "event manage",
        "Select the event to open its management view; reopen here if the session expires.",
      ],
      ["event create", "Create a draft with title, description and terms."],
      ["event preview", "Check questions and terms before opening."],
      [
        "event open",
        "Publish the validated application when ready to accept signups.",
      ],
      [
        "event roster",
        "Inspect confirmed and reserve entries before changing admission or team assignments.",
      ],
      [
        "event close",
        "Stop regular admission; reserves may still join and be promoted.",
      ],
      [
        "event reopen",
        "Resume regular admission if deadline and capacity allow.",
      ],
      ["event team list", "Review permanent event teams and their membership."],
      [
        "event draft start",
        "Begin an eligible event draft; this is separate from normal game picking.",
      ],
      [
        "event finish",
        "Finish only after resolving active matches, rooms and outstanding availability.",
      ],
    ],
  },
  {
    id: "organise-match",
    label: "Manage standalone event matches",
    organiser: true,
    intro:
      "Choose the exact event and match in the private panel or open Manage match on its saved announcement. Reopen via manage after expiry; never assume a default game is the original target. Saved changes and Discord delivery can differ.",
    steps: [
      [
        "event-game manage",
        "Select a match or create a new announcement, then review available state-dependent actions.",
      ],
      [
        "event-game announce",
        "Schedule with type, time and map; invite active teams and check delivery.",
      ],
      [
        "event-game registered",
        "Review reaction availability; unknown evidence is not zero. Use game to select an exact match.",
      ],
      [
        "event-game sides",
        "Configure playing sides from the invited teams before starting.",
      ],
      [
        "event-game lock",
        "Freeze verified availability before substitutions or late additions.",
      ],
      [
        "event-game swap",
        "Replace a locked starter using out and in (verified same-team substitute).",
      ],
      [
        "event-game add",
        "Add eligible late players using player and optional player2.",
      ],
      [
        "event-game pick",
        "Assign a guest using player and side (pool to undo); preserve permanent membership.",
      ],
      [
        "event-game rooms",
        "Prepare or retry the exact match’s side rooms; clear only after returning players.",
      ],
      [
        "event-game move",
        "Use direction:sides or back to move eligible connected players. Return and clear rooms before changing guest assignments.",
      ],
      [
        "event-game start",
        "Record actual start separately from voice movement.",
      ],
      [
        "event-game result",
        "Record the outcome; a saved result does not prove cleanup or attendance.",
      ],
      [
        "event-game participants",
        "Explicitly record actual participants; reactions do not prove attendance.",
      ],
    ],
  },
  {
    id: "organise-scenario",
    label: "Organise scenarios",
    organiser: true,
    intro:
      "Use the current scenario dashboard and verify the stage before resuming or cancelling. A restart does not guarantee restoration of private prompts or timers.",
    steps: [
      [
        "registered",
        "Open the current game panel and scenario dashboard when available.",
      ],
      [
        "game scenario status",
        "Inspect the active stage and available actions.",
      ],
      [
        "game scenario start",
        "Start an eligible stage; use stage when needed.",
      ],
      ["game scenario resume", "Resume only when the scenario supports it."],
      [
        "game scenario pool",
        "Configure the eligible class pool using classes where applicable.",
      ],
      [
        "game scenario cancel",
        "Cancel deliberately after checking the current state.",
      ],
    ],
  },
  {
    id: "tierlist",
    label: "Run a tier-list review",
    organiser: true,
    intro:
      "Follow the current community/reviewer prompt. Review provisional placements before advancing; do not treat a partial result as final.",
    steps: [
      [
        "tierlist start",
        "Start a new review with the optional player selection settings.",
      ],
      ["tierlist show", "Inspect progress and the current review state."],
      ["tierlist next", "Advance when the current phase permits."],
      ["tierlist rereview", "Revisit a placement using player."],
      ["tierlist final", "Begin final review once placements are complete."],
    ],
  },
  {
    id: "moderation",
    label: "Review a player privately",
    organiser: true,
    intro:
      "Use private moderation views for authorised review; do not share evidence publicly or repeat a change after an uncertain response.",
    steps: [
      [
        "modcheck",
        "Select player to open the private review and available moderation actions.",
      ],
      [
        "punish add",
        "Direct shortcut: supply player, reason and duration for an authorised punishment.",
      ],
      ["punish remove", "Supply player to clear active expiry, not history."],
      [
        "punish expunge",
        "Only after authorised review, select the exact history entry to remove.",
      ],
      [
        "username update",
        "Review oldusername and newusername before an authorised identity correction.",
      ],
    ],
  },
  {
    id: "recovery",
    label: "Technical recovery and repair",
    organiser: true,
    intro:
      "Inspect saved state and exact evidence before retrying a mutation. Normal-game repair is not event-game recovery. Never assume an uncertain Discord response means nothing happened.",
    steps: [
      [
        "game diagnostics",
        "Inspect the current Friendly War before taking corrective action.",
      ],
      [
        "recover-game",
        "Use phase and relevant original message evidence for normal-game recovery; review the preview.",
      ],
      [
        "fix-game inspect",
        "Inspect normal-game repair evidence before selecting a corrective operation.",
      ],
      [
        "event-game view",
        "Inspect the exact event match and saved delivery state.",
      ],
      [
        "event-game publish",
        "Retry pending delivery; investigate uncertain sends instead of replaying them.",
      ],
      [
        "event-game recover",
        "Refresh saved event-match announcements, or recover an exact uncertain message with matching evidence.",
      ],
      [
        "event-game resolve-delivery",
        "Investigate an uncertain attempt before a deliberate retry or skip; supply team, attempt, decision and reason.",
      ],
    ],
  },
];

# Design exploration

All models assume ordinary match victory, equal starting opportunity, explicit participation in an authorised custom match, and only bot elapsed time/Discord membership/voice state as dependable live inputs. No nexus or phase telemetry. A mechanic being enforceable does not make it enjoyable.

| Model                                          | Real tactical decision                                              | Weakness                                                                                     | Verdict                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| A Fixed arsenal (e.g. two Radio, one Blackout) | Timing, scarce uses                                                 | Hoard for decisive rush; short games may never use cards, long games go quiet                | Good simplest fallback                                                              |
| B Renewable economy                            | Spend cheap twice or stronger once, timing vs expiry                | Credits and cooldowns add modest UI; limitless banking dangerous                             | Preferred capped interval economy                                                   |
| C Draft                                        | Choose composition based on team style; public pick allows planning | Pre-game ceremony; shared pool/order advantage; players cannot predict match needs           | Defer; independent symmetric draft if later tested                                  |
| D Random hands                                 | Adapt tactics each match, uncertainty                               | Unequal combinations, bad draws, redraw chores; less agency                                  | Defer; mirrored hands only if experimental                                          |
| E Attack + defence                             | Bluff, bait a shield, counter a rush                                | Reaction-time Discord minigame; shields favour attentive controllers; denial can feel wasted | Passive protection initially; optional pre-armed one-use shield only after playtest |
| F Escalation                                   | Plan around unlocks, change tempo                                   | Phase clock unreliable; stronger late attacks coincide with decisive fights                  | Use elapsed-time replenishment, no strength escalation                              |
| Hybrid B + A                                   | Public known choices, limited renewed opportunities                 | Some resource expiry pressure                                                                | Preferred                                                                           |

Avoid resource awards for kills, nexus damage, phase transitions, successful rushes or self-reported achievements: unavailable telemetry or incentives to lie/snowball. Equal per-team credits, not per-player credits. No loser bonuses or leader detection. Independent windows avoid initiative advantage; identical choices but different play styles generate variety.

## Pre-match risk exchange: The Gamble

User suggested a voluntary random own-team class ban in exchange for one additional sabotage use. Strong thematic fit: suspense, pre-match team debate, reveal, adjustment of class strategy; normal win remains primary. Prefer blind simultaneous choices and independent broad draws, not a random hand or weighted tier list. A weak/unused class draw can feel lucky; a strategically central class can change team plans. A fixed cost with random consequence is simpler than wagering credits or rerolling. It increases RNG in otherwise symmetric games and may be dominated by decline (permanent ban vs one temporary attack) or take (if most classes irrelevant). Keep it optional, once per match, never recurring. Test uptake and class-pool impacts; see recommended rules. Do not require organiser to curate a weak-class pool each match; validate actual bans and modifier compatibility.

## Ownership

| Controller                    | Benefit                                                 | Cost                                                                 |
| ----------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------- |
| Captain only                  | Existing authority, simplest                            | Already drafts, bans and leads fights; single point of failure       |
| Dedicated commander           | Meaningful role, can focus on coordination              | May distract from gameplay; another person to select                 |
| Captain-appointed deputy      | Low ceremony, captain retains fallback; trusted spender | Transfer/races need guards                                           |
| Everyone shares pool          | Accessible, collaborative                               | Duplicate requests, grief, pressure to spend, busy UI                |
| Multiple individual abilities | Role identity                                           | Coordination overhead, balance by roster size, more panels           |
| Private voting                | Team consent                                            | Too slow in combat, notification spam, strategic information leakage |
| Scheduled in advance          | No midgame clicks                                       | Not tactical, wasted during downtime, mimics Impostors               |

Prefer exactly one active controller at a time, default captain, pre-match optional delegate, captain can reclaim, organiser emergency reassign. No unattended auto-firing. No need for all players to enable DMs: public/own-team panel opener plus ephemeral editor. Controller is a team role, not an individual score. Controller has same eligibility as ordinary noncaptain. Controller cannot be made safe by delegation. Do not require captain to stay in voice to access controls if a current authorised player; disconnected voice is not equivalent to Discord account unavailable.

## What receiving teams get

Warning gives a few seconds to announce backup caller, finish a call, delay a push or switch to concise chat. Random affected players create funny miscommunications without a named victim hunt. Protected captain can relay instructions. Most teammates remain functional; no repeated punishment of same player in a burst. Public known arsenal creates suspense without secret cards. Both sides can bluff by holding credits or coordinating an attack without firing. No forced audible alerts, DMs per activation, public target shaming or claims of game impact. Short team-channel announcements and postgame neutral recap. Defenders may still dislike forced interference; opt-in match rules, staff stop and short durations essential.

| Perspective         | Value / drawback                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------- |
| Ordinary player     | Play normally, occasionally adapt; no panel spam                                                         |
| Captain             | Can focus on shotcalling via deputy; protected from forced effects, not exempt from ordinary voice rules |
| Controller          | Timing and economy; one click then warning, not a second game                                            |
| Competitive player  | Opportunity costs and predictable limits; outcome noise means initially unrated                          |
| Casual              | Three understandable abilities; surprise without long helplessness                                       |
| Organiser           | One safety panel; no phase sync, monitoring only on fault                                                |
| Repeatedly affected | Hard individual guard, brief effects, emergency staff help; random selection alone insufficient          |

## Other mechanics

Automatically enforceable: existing mute/deafen/move; a team-only short warning or protection marker is safe bot state. A reversible shield that blocks next reservation is possible but risks wasting opponents' scarce credits and adds UI. Avoid moving whole team, repeated forced reconnection, sound spam, command blocking, removing team roles, disabling text chat or permissions-wide changes. Honour-based examples (no chat for 30s, no specific class or item, mandatory regroup) are unverifiable, may disrupt actual combat and require staff policing; reject for v1. Minecraft damage, inventory, class lock, cooldown, phase/nexus triggers require game integration not present. Do not introduce broad streaming restrictions purely for competitive sabotage; existing isolated channel explicitly denies Stream.

## Naming

- **Sabotages**: direct, understandable, matches user's working name, command slug sabotages; preferred even if plural sounds slightly unusual.
- Signal Warfare: thematic and precise, somewhat less obvious to first-time players.
- Countermeasures: suggests defence more than offence.
- Tactical Interference: clear but dry.
- Disruption / Communications Warfare: concise or accurate respectively, less playful.
  Keep established Radio Silence, Blackout, Quarantine names; do not invent lore, card rarities or progression.

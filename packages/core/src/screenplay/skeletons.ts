/**
 * Story skeletons, copied verbatim from the owner's AIKONIC project (`../aikonic/skeletons.js`, 2026-12-12): only the
 * `scifi` and `comedy` categories (PLAN-NEXT B3). Structure-only templates with 12 beats each; used only for
 * 10-minute episodes, where the bible call picks one and maps its beats onto 5 chunks of 120 s.
 */

export type Skeleton = {
  id: string;
  name: string;
  engine: string;
  tone: string;
  roles: string[];
  setpieces: string[];
  beats: string[];
};

export const SKELETONS: Record<'scifi' | 'comedy', Skeleton[]> = {
  "scifi": [
    {
      "id": "scifi-rebellion",
      "name": "The Rebellion",
      "engine": "An underdog crew joins a hopeless revolt against a vast power and must win one decisive battle.",
      "tone": "epic, operatic score feel, huge scale contrasted with small cockpits",
      "roles": [
        "young pilot or soldier with a gift",
        "veteran captain who lost faith",
        "the enemy commander who believes in order",
        "the voice of the revolt",
        "a machine or alien companion"
      ],
      "setpieces": [
        "escape from a planet under attack",
        "dogfight through debris or rings",
        "infiltration of an enemy ship",
        "fleet battle with a desperate manoeuvre"
      ],
      "beats": [
        "The hero's small world under the empire's shadow; a gift shown.",
        "The empire strikes the hero's home; escape with the veteran.",
        "The rebellion is reached; the odds are explained.",
        "Training and first mission; a near disaster.",
        "The enemy commander shown as human and convinced.",
        "A daring raid steals a key secret.",
        "Midpoint: the secret reveals a weapon or plan that ends the revolt.",
        "The rebels are hunted; the veteran sacrifices or betrays.",
        "Lowest point: the fleet broken, the hero blames themselves.",
        "The gift plus the companion reveal a way.",
        "The decisive battle; the hero's manoeuvre turns it.",
        "Victory with a cost; a new order begins, the hero changed."
      ]
    },
    {
      "id": "scifi-contact",
      "name": "First Contact",
      "engine": "Humans meet a non-human intelligence and must understand it before fear starts a war.",
      "tone": "awe and dread, quiet, scale of the unknown",
      "roles": [
        "the expert who listens",
        "the commander who fears",
        "the alien presence",
        "a child or outsider who sees differently"
      ],
      "setpieces": [
        "arrival",
        "first communication attempt",
        "misunderstanding that kills",
        "the message understood"
      ],
      "beats": [
        "The expert's personal loss and gift for listening.",
        "Arrival of the unknown; the world panics.",
        "The expert is recruited; first contact attempt.",
        "Small progress; a pattern found.",
        "The commander pushes for force.",
        "A breakthrough moment of shared meaning.",
        "Midpoint: a misunderstanding leads to deaths.",
        "Countdown to attack; the expert is removed.",
        "Lowest point: war seems certain.",
        "The outsider's insight unlocks the message.",
        "The expert acts against orders to deliver understanding.",
        "A changed humanity; the expert's personal loss reframed."
      ]
    },
    {
      "id": "scifi-loop",
      "name": "The Loop",
      "engine": "The hero relives the same stretch of time and must use every repeat to change the outcome.",
      "tone": "playful then haunting, repetition with variations",
      "roles": [
        "looping hero",
        "the person who must be saved or stopped",
        "the one who notices the hero has changed",
        "the cause of the loop"
      ],
      "setpieces": [
        "the first death",
        "montage of failed attempts",
        "using the loop for fun",
        "the perfect run"
      ],
      "beats": [
        "The day as it first happens; the bad ending.",
        "The hero wakes and it repeats.",
        "Confusion, then testing the rules.",
        "Using the loop for gain or fun.",
        "Despair: nothing changes the outcome.",
        "Learning about the people around them; empathy grows.",
        "Midpoint: the cause of the loop is discovered.",
        "Trying to break the loop makes things worse.",
        "Lowest point: the hero is ready to give up.",
        "The real thing that must change is inside the hero.",
        "The perfect run, using everything learned.",
        "The new day; a small gesture shows the change."
      ]
    },
    {
      "id": "scifi-derelict",
      "name": "The Derelict",
      "engine": "A small crew boards an abandoned ship or station and discovers why everyone vanished.",
      "tone": "tense, dark corridors, sound design, few people",
      "roles": [
        "practical engineer",
        "ambitious captain",
        "the company or authority voice",
        "the thing aboard"
      ],
      "setpieces": [
        "boarding",
        "the logs",
        "separated in the dark",
        "escape as the ship fails"
      ],
      "beats": [
        "The crew's routine and frictions; a distress signal.",
        "Boarding the derelict; eerie details.",
        "Logs reveal the last days of the old crew.",
        "Something is still aboard; first sign.",
        "The captain wants the cargo; the engineer wants out.",
        "A crew member is lost.",
        "Midpoint: the truth of what happened, and their own ship is compromised.",
        "Split up; paranoia; the authority's hidden orders.",
        "Lowest point: trapped with failing systems.",
        "The engineer's practical idea.",
        "Escape sequence as the derelict fails.",
        "Survivors in silence; the last image hints it isn't over."
      ]
    },
    {
      "id": "scifi-system",
      "name": "The Perfect System",
      "engine": "In a society that seems perfect, one person discovers the hidden price and decides to expose it.",
      "tone": "clean surfaces, cracks appear, cold to warm",
      "roles": [
        "loyal citizen",
        "an outsider or rebel",
        "the architect of the system",
        "a friend who chooses comfort"
      ],
      "setpieces": [
        "the perfect day",
        "the glitch",
        "the forbidden zone",
        "broadcasting the truth"
      ],
      "beats": [
        "A perfect day in the system; the hero believes.",
        "A glitch: something doesn't add up.",
        "Investigation in secret; the rebel appears.",
        "Seeing the hidden price.",
        "The friend warns the hero to stop.",
        "Joining the rebels; first act of defiance.",
        "Midpoint: the architect personally invites the hero to join them.",
        "The hero is caught; the friend betrays them for comfort.",
        "Lowest point: memory or freedom almost taken.",
        "A detail from the perfect day becomes the weapon.",
        "Exposing the truth to everyone.",
        "The system cracks; an imperfect, freer world begins."
      ]
    }
  ],
  "comedy": [
    {
      "id": "comedy-fish",
      "name": "Fish Out of Water",
      "engine": "A person is dropped into a world whose rules they don't understand and must fit in.",
      "tone": "bright, culture-clash gags that turn warm",
      "roles": [
        "the outsider",
        "a local who finds them ridiculous",
        "a local who adopts them",
        "someone who wants them gone"
      ],
      "setpieces": [
        "arrival disaster",
        "failed attempt to blend in",
        "the outsider's skill saves the day",
        "a public event"
      ],
      "beats": [
        "The outsider's world where they are great.",
        "The reason they must go somewhere totally different.",
        "Arrival disaster.",
        "Trying to apply old rules; gags escalate.",
        "A local adopts them; first small win.",
        "Learning the new rules; a montage of progress.",
        "Midpoint: they fit in, and maybe even love it.",
        "The old world calls them back; or someone exposes them.",
        "Lowest point: belonging nowhere.",
        "They combine both worlds.",
        "A public event where the combination wins.",
        "Choosing where to belong; a gag callback."
      ]
    },
    {
      "id": "comedy-lie",
      "name": "The Lie That Snowballs",
      "engine": "A small lie grows into an absurd structure that must be maintained at any cost.",
      "tone": "escalating farce, doors, timing",
      "roles": [
        "the liar",
        "the person they lied to",
        "the accomplice who keeps adding",
        "the one who can expose everything"
      ],
      "setpieces": [
        "the first lie",
        "maintaining two versions at once",
        "the dinner where everyone meets",
        "the collapse"
      ],
      "beats": [
        "The liar's ordinary problem.",
        "The small lie that solves it.",
        "The lie needs a second lie.",
        "An accomplice joins and makes it bigger.",
        "Living a double life; gags of near exposure.",
        "The lie brings unexpected benefits.",
        "Midpoint: the lie becomes enormous; no way back.",
        "The exposer gets close.",
        "Everything collapses publicly.",
        "Facing the truth and the people hurt.",
        "A big honest gesture, funnier than the lie.",
        "Life after the truth, better; final wink."
      ]
    },
    {
      "id": "comedy-duo",
      "name": "The Mismatched Duo",
      "engine": "Two opposite people must travel or work together to reach a goal by a deadline.",
      "tone": "banter-driven, odd couple, set pieces on the road",
      "roles": [
        "the uptight one",
        "the chaotic one",
        "the goal waiting at the end",
        "colourful people met on the way"
      ],
      "setpieces": [
        "vehicle disaster",
        "a stop with strange locals",
        "a night that goes off the rails",
        "the arrival rush"
      ],
      "beats": [
        "Each in their own life; why they need the goal.",
        "Forced to go together.",
        "First disaster; they blame each other.",
        "Colourful stop; one shows a hidden skill.",
        "A night that goes off the rails.",
        "Bonding moment: a confession.",
        "Midpoint: they become a team.",
        "A betrayal or misunderstanding splits them.",
        "Lowest point: apart, goal lost.",
        "Each uses what they learned from the other.",
        "Reunited for a rush to the goal.",
        "Arrival; the friendship is the real goal; callback."
      ]
    },
    {
      "id": "comedy-swap",
      "name": "The Swap",
      "engine": "Two people swap lives, roles or bodies and must survive in each other's shoes.",
      "tone": "physical comedy, perspective flips",
      "roles": [
        "person A",
        "person B",
        "people around each who don't know",
        "the cause of the swap"
      ],
      "setpieces": [
        "the swap",
        "first day in the other life",
        "a crucial event for one of them",
        "swapping back"
      ],
      "beats": [
        "A and B dislike or misunderstand each other.",
        "The swap happens.",
        "Panic; rules of the swap.",
        "First day in the other's life: disasters.",
        "Each starts fixing the other's life.",
        "Learning what the other really deals with.",
        "Midpoint: they like the new lives; complications.",
        "A crucial event goes wrong because of the swap.",
        "Lowest point: both lives in ruins.",
        "Working together to fix it.",
        "The swap back at the crucial moment.",
        "Back in their lives with new respect; callback gag."
      ]
    },
    {
      "id": "comedy-event",
      "name": "The Event From Hell",
      "engine": "One important event (wedding, party, launch) where everything that can go wrong does.",
      "tone": "ensemble, real-time feeling, chaos with heart",
      "roles": [
        "organiser who needs it perfect",
        "the guest of honour",
        "chaos agent",
        "ex or rival who shows up",
        "the calm one"
      ],
      "setpieces": [
        "preparations",
        "the first disaster",
        "the speech",
        "the finale that turns the chaos into joy"
      ],
      "beats": [
        "Why the event must be perfect.",
        "Final preparations; cracks.",
        "Guests arrive; the chaos agent.",
        "First disaster, covered up.",
        "Subplots escalate across the ensemble.",
        "The ex or rival shows up.",
        "Midpoint: a disaster that can't be hidden.",
        "Everyone blames the organiser.",
        "Lowest point: event cancelled or ruined.",
        "The calm one reminds them what matters.",
        "An improvised finale better than the plan.",
        "The morning after; everyone changed; final gag."
      ]
    }
  ]
};

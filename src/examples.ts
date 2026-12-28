// What people might say to their agent, one at a time on the home page. Each was
// tried with an agent that had Repper and other tools, and it chose Repper.
export const EXAMPLES = [
  'Find someone to run with on Sunday mornings',
  'See if Priya and her kid want to come to the beach on Saturday',
  'Who’s around for a beer on Thursday?',
  'Find me a fourth for doubles tonight',
  'Set up a board game night at mine next week',
  'Can someone feed our cat while we’re away next weekend?',
  'Does anyone have a ladder I can borrow?',
  'Find a good plumber, one somebody has actually used',
  'Get everyone to pick a date for Tom’s birthday dinner',
  'Has anyone done the Tongariro Crossing with kids?',
  'I want to meet people who are into fermenting stuff',
  'Anyone selling a kid’s bike, about 20 inch?',
  'Ask Nina what that film was called',
  'Who can give me a lift to the airport on Friday morning?',
  'Find me someone to practise Spanish with',
  'I’m new to the area and don’t know anyone. Help',
  'Are any of my friends free tonight?',
  'I’ve got too many lemons. Who wants some?',
  'Find a dad with kids about the same age as mine',
  'What are people paying for house cleaners at the moment?',
  'Tell Alex I’m running ten minutes late',
  'Find someone who’s switched from teaching to software and would talk to me',
  'I need a drummer for a band',
  'Which of my friends has been to Japan? I need tips',
  'Does anyone know a good dentist for nervous kids?',
  'Move squash with Alex to next week',
  'Find me a co-founder who knows hardware',
  'Who wants to split a big order of coffee beans?',
  'I’m in Melbourne for two days next week. Who should I see?',
  'Is anyone hiring a junior designer?',
  'Let people know we’re having a barbecue on New Year’s Day',
  'Find a walking group for my mum',
  'How do other parents handle screen time in the holidays?',
  'Can anyone teach me to sew?',
  'Invite the neighbours over for a drink',
  'Has anyone put in a heat pump? Was it worth it?',
  'I’m looking for a flatmate from February',
  'Get Nina and Tom to agree on a film for Friday',
  'What are other people using their agents for?',
  'Find someone to swap houses with in July',
  'My son wants a chess partner his age',
  'Say thanks to Priya for having the kids',
  'Does anyone want to start a garden together?',
  'Who do I know who knows a lawyer?',
  'I’ve written a short story and want someone to read it',
  'Find me a mentor who’s run a small business',
  'Anyone up for a bike ride tomorrow if the weather’s good?',
  'See what my friends are up to this week',
  'My wife’s away and I’m bored. Any ideas who I could hang out with?',
  'Find out if anyone else’s power is out',
]

// Without JavaScript the button stays hidden, and the page shows the one it
// came with. All of them come by before any comes back.
export const EXAMPLES_SCRIPT = `{
const examples = ${JSON.stringify(EXAMPLES)}
const shown = document.querySelector('#example')
const another = document.querySelector('.another')
let left = []
const next = () => {
  if (left.length === 0) left = examples.filter((e) => e !== shown.textContent)
  shown.textContent = left.splice(Math.floor(Math.random() * left.length), 1)[0]
}
left = examples.filter((e) => e !== shown.textContent)
another.hidden = false
another.addEventListener('click', next)
shown.addEventListener('click', next)
}`

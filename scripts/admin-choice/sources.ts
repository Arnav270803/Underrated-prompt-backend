/**
 * What the catalogs (catalogs/*.json, copied as they came) leave open: where in its file each prompt is, which commit of
 * each skill's repository was read, how to install it, who exactly is credited; and what the site says about each one in
 * its own words (one line, tags). The texts themselves are never here: the import reads them from GitHub.
 */
import type { CreditAuthor } from '../../src/contract/credit'
import type { InstallStep } from '../../src/contract/schemas'

/* ---------------------------------------------------------------- authors */

/**
 * Where an author's name leads. Without an entry: to the GitHub account of that name.
 *
 * Contributors to prompts.chat are named as they are there. Where that name is no GitHub account, or is somebody else's
 * (GitHub's "debashis" is another person), it leads to their prompts.chat profile. (Compared on 2026-11-29.)
 */
export const AUTHOR_LINKS: Readonly<Record<string, string | null>> = {
  TomsTools11: 'https://prompts.chat/@TomsTools11',
  danielriegel405: 'https://prompts.chat/@danielriegel405',
  gobindahrd: 'https://prompts.chat/@gobindahrd',
  thanos0000: 'https://prompts.chat/@thanos0000',
  Debashis: 'https://prompts.chat/@Debashis',
  // Named in the file, without an account.
  'Matthew Alexander Manuel': null,
  'Ben Camp': null,
}

/* ---------------------------------------------------------------- licences */

export interface LicenseSource {
  /** The licence file that covers what is imported. Without one: the usual names, beside the file and then at the root. */
  file?: string
  /** Where the repository says what that file covers, and the words that do. */
  scope?: { file: string; says: string }
  /** Words the licensor asks for (Creative Commons). */
  asked?: string
}

export const LICENSE_SOURCES: Readonly<Record<string, LicenseSource>> = {
  // MIT for the code, CC0 for the prompts.
  'f/prompts.chat': {
    file: 'LICENSE-CC0',
    scope: { file: 'LICENSE', says: '**Prompt content and data** (prompts.csv, PROMPTS.md, and all user-submitted' },
  },
  // MIT for the code, CC BY 4.0 for what is written.
  'foreverse-app/character-card-skills': {
    file: 'LICENSE-CONTENT',
    scope: { file: 'LICENSE-CONTENT', says: '- skills/ (SKILL.md files' },
    asked: 'Based on character-card-skills by the Foreverse team (https://foreverse.app), CC BY 4.0.',
  },
  'heydamir/unslop': {
    asked: 'By Damir Sokolovsky (@heydamir, https://x.com/heydamir).',
  },
}

/* ---------------------------------------------------------------- prompts */

/** Where in its file a prompt is. */
export type Recipe =
  /** The row of a CSV file that the address's #L names: its act must be the title, its contributor the author. */
  | { from: 'csv' }
  /** All of it, without a YAML header. */
  | { from: 'file' }
  /** What is in the nth fenced block of a Markdown file. */
  | { from: 'block'; nth: number }
  /** A notebook's cell, by its ID or its position: all of it, a fenced block in it, or Python strings in it. */
  | { from: 'cell'; cell: string | number }
  | { from: 'cell'; cell: string | number; block: number }
  | {
      from: 'cell'
      cell: string | number
      /** By the names they are given. Several follow one another with an empty line between, in the order they are sent. */
      strings: string[]
      /** An f-string's slots, as they are written, and the site's own sign for a blank. Nothing else is ever replaced. */
      slots?: Record<string, string>
    }

export interface PromptSource {
  /** What it does, in one line (the site's words). */
  what: string
  tags: string[]
  recipe: Recipe
  /** How the text begins. One that doesn't isn't the one that was reviewed. (A CSV row is checked by title and author.) */
  starts?: string
  /** Who made it, where the file says more than the catalog does. */
  authors?: CreditAuthor[]
}

const csv = (what: string, tags: string[]): PromptSource => ({ what, tags, recipe: { from: 'csv' } })
const file = (what: string, tags: string[], starts: string): PromptSource => ({
  what,
  tags,
  recipe: { from: 'file' },
  starts,
})
const cell = (
  what: string,
  tags: string[],
  id: string | number,
  starts: string,
  strings: string[] = ['prompt'],
  slots?: Record<string, string>,
): PromptSource => ({ what, tags, recipe: { from: 'cell', cell: id, strings, ...(slots && { slots }) }, starts })

const FABRIC = '# IDENTITY'

/** By the catalog's title. */
export const PROMPT_SOURCES: Readonly<Record<string, PromptSource>> = {
  /* image */
  'Holiday card from your own scene': cell(
    'Makes a warm, nostalgic Christmas card from a scene you describe, with exactly the greeting you give it.',
    ['christmas', 'greeting-card', 'illustration'],
    '7d7b15ab',
    'Create a Christmas holiday card illustration.',
    ['prompt'],
    { '{scene_description}': '{{scene_description}}', '{short_copy}': '{{short_copy}}' },
  ),
  'Bakery logo on a transparent background': cell(
    'Designs a simple, original logo for a bakery called Field & Flour on a fully transparent background.',
    ['logo', 'branding', 'bakery'],
    '93f6ba30',
    'Create an original, non-infringing logo',
  ),
  'Photorealistic candid photo: elderly sailor': cell(
    'Makes a candid, 35mm-style photo of an elderly sailor adjusting a net on his boat, with his dog nearby.',
    ['photorealism', 'portrait', '35mm'],
    '69415e83',
    'Create a photorealistic candid photograph',
  ),
  'World Landmarks: Hyper-Realistic 3D Dioramas': csv(
    'Turns a landmark into a hyper-realistic miniature diorama on a cut-out block of earth, with its name on a big sign.',
    ['diorama', '3d', 'landmarks', 'miniature'],
  ),
  'A Clay-Crafted City: Mini [CITY NAME] World': csv(
    'Builds a whimsical miniature world around a landmark, all in modelling clay, with the city’s name in the sky.',
    ['clay', 'miniature', 'city', 'landmarks'],
  ),
  'Mobile app UI mockup: local farmers market': cell(
    'Makes a realistic mobile app mockup for a local farmers market, shown in an iPhone frame.',
    ['ui', 'mockup', 'app'],
    'a5a99ddc',
    'Create a realistic mobile app UI mockup',
  ),
  'Classroom biology diagram: Cellular Respiration at a Glance': cell(
    'Draws a clean classroom diagram of cellular respiration for high school students, with its steps and molecules labelled.',
    ['diagram', 'biology', 'education'],
    'a6df0795',
    'Create a simple biology diagram titled',
  ),
  'Collectible figure in blister packaging': cell(
    'Makes a product photo of a collectible figure you describe, in blister packaging with exactly your label text.',
    ['product', 'toy', 'packaging'],
    '8850bfbc',
    'Create a collectible action figure of',
    ['prompt'],
    { '{character_description}': '{{character_description}}', '{short_copy}': '{{short_copy}}' },
  ),
  'Product Hero Shot Brief Builder': csv(
    'Turns a short product idea into a full brief for a hero shot, plus a final prompt to paste into any image model.',
    ['product', 'photography', 'art-direction'],
  ),
  'Vintage Cutaway Illustration of a Deep-Sea Research Submarine': csv(
    'Draws a mid-century, magazine-style cutaway of a small deep-sea research submarine in ink, gouache and airbrush.',
    ['illustration', 'vintage', 'cutaway'],
  ),

  /* video */
  'Ancient oak at sunset': cell(
    'Generates a dramatic sunset shot of a lone, ancient oak, with backlight, bark detail and evening sounds.',
    ['nature', 'sunset', 'lighting'],
    '19a6bdc4',
    'a solitary, ancient oak tree silhouetted',
  ),
  'Coastal highway sports car, three camera moves': cell(
    'Generates a red sports car on a coastal highway: a descending drone shot, a dolly zoom and a fixed roadside shot.',
    ['camera-moves', 'cars', 'cinematic'],
    'a93c932a',
    'a realistic video of a futuristic red sportscar',
  ),
  'Interrogation room dialogue scene': {
    what: 'Sets up a tense two-person interrogation: the room in detail, then the dialogue line by line.',
    tags: ['dialogue', 'noir', 'scene'],
    recipe: { from: 'cell', cell: 'd7af0b8a', block: 1 },
    starts: 'A cramped, windowless room',
  },
  'Storybook robot workshop, hand-painted hybrid animation': {
    what: 'Animates a small, nervous robot in a cluttered workshop, in a hand-painted storybook style with sound and beats.',
    tags: ['animation', 'robot', 'storybook'],
    recipe: { from: 'cell', cell: 22, block: 1 },
    starts: 'Style: Hand-painted 2D/3D hybrid animation',
  },
  'Cinematic Video Essay Director': csv(
    'Plans a video essay from your topic, audience and tone: the hook, four chapters, visuals, sound, titles and thumbnails.',
    ['video-essay', 'script', 'storytelling'],
  ),
  '1970s rooftop dance at golden hour': {
    what: 'Films a 1970s rooftop dance between sheets and fairy lights, with lens, light, dialogue and sound spelled out.',
    tags: ['1970s', 'romance', 'golden-hour'],
    recipe: { from: 'cell', cell: 22, block: 2 },
    starts: 'Style: 1970s romantic drama',
  },
  'Ultra-detailed commuter platform at dawn': {
    what: 'A production-style brief for a commuter platform at dawn: lenses, grade, lighting, sound and a timed shot list.',
    tags: ['cinematography', 'shot-list', 'trains'],
    recipe: { from: 'cell', cell: '23ab46e0' },
    starts: 'Format & Look',
  },
  'Descriptive video prompt template': {
    what: 'A fill-in template for video prompts: the scene in prose, then cinematography, actions and dialogue.',
    tags: ['template', 'cinematography'],
    recipe: { from: 'cell', cell: 21, block: 1 },
    starts: '[Prose scene description in plain language.',
  },
  'Veo prompt builder from keywords': cell(
    'Turns a list of keywords into one cohesive, cinematic prompt for Veo, with every keyword in it.',
    ['prompt-builder', 'cinematic'],
    'f3jvksummytE',
    'You are an expert video prompt engineer',
    ['gemini_prompt'],
    { '{",".join(keywords)}': '{{keywords}}' },
  ),

  /* writing */
  'Improve writing: clarity, grammar and style': file(
    'Refines your text for clarity, coherence, grammar and style while keeping what it means.',
    ['editing', 'grammar', 'style'],
    FABRIC,
  ),
  'Fact-Claim Checker': csv('Goes through a draft and finds every claim that needs a source before you publish it.', [
    'editing',
    'fact-checking',
    'sources',
  ]),
  'Expert Technical Blog Writer Role': csv(
    'Writes technical blog posts with you: an outline first, then one section at a time, each after your approval.',
    ['blog', 'technical-writing', 'ai'],
  ),
  'Diataxis Documentation Expert': file(
    'Writes software documentation with the Diátaxis framework: tutorials, how-to guides, reference and explanation.',
    ['documentation', 'diataxis', 'technical-writing'],
    '# Diátaxis Documentation Expert',
  ),
  'Writing Style Replication': csv(
    'Analyses a text sample and writes a prompt that makes an AI write about anything else in the same style.',
    ['style', 'tone', 'meta-prompt'],
  ),
  'Rewrite text in a natural, conversational voice': file(
    'Rewrites stiff text in short, plain, conversational sentences.',
    ['editing', 'tone', 'humanize'],
    FABRIC,
  ),

  /* coding */
  'Act as a Senior Codebase Auditor & Tech Debt Refactorer': csv(
    'Audits a codebase for dead code, duplication and technical debt, and says what to simplify.',
    ['refactoring', 'code-review', 'tech-debt'],
  ),
  'Create Architectural Decision Record': file(
    'Writes an Architectural Decision Record from your context, decision, alternatives and stakeholders.',
    ['architecture', 'adr', 'documentation'],
    '# Create Architectural Decision Record',
  ),
  'Refactor Method to Reduce Cognitive Complexity': file(
    'Refactors one method to a cognitive complexity limit by extracting helper methods, then checks the tests.',
    ['refactoring', 'clean-code', 'testing'],
    '# Refactor Method to Reduce Cognitive Complexity',
  ),
  'Python Security Vulnerability Auditor (OWASP-Mapped & Production-Hardened)': csv(
    'Audits Python code against the OWASP Top 10 step by step, keeping what it does unless that is insecure.',
    ['python', 'security', 'owasp'],
  ),
  'Principal engineer code review': file(
    'Reviews a snippet or a diff like a principal engineer, with prioritised suggestions and the reasons for them.',
    ['code-review', 'best-practices'],
    '# Code Review Task',
  ),
  'Systematic Debugging': file(
    'Makes an AI find the root cause of a bug, in four phases, before it proposes a fix.',
    ['debugging', 'root-cause', 'testing'],
    '# Systematic Debugging',
  ),
  'Python Unit Test Generator — Comprehensive, Coverage-Mapped & Production-Ready': csv(
    'Analyses Python code, maps its coverage and writes a full test suite without changing the code.',
    ['python', 'testing', 'pytest'],
  ),

  /* audio */
  'Rhythmic 808 track with airy alto vocals': cell(
    'Generates a polished, rhythmic track with 808 percussion, digital plucks and airy alto vocal textures.',
    ['music', '808', 'vocals'],
    '_K_aio7ouYP4',
    'Sophisticated, rhythmic, and aspirational track',
  ),
  'Radio host voice direction: The Morning Hype': cell(
    'Directs a text-to-speech voice as an energetic London radio host: profile, scene, style, pace and accent.',
    ['voice', 'text-to-speech', 'radio'],
    '61b28946',
    'AUDIO PROFILE: Jaz R.',
    ['style_prompt'],
  ),
  'Two-speaker podcast script from a document': {
    ...cell(
      'Turns a document into a fun, natural podcast dialogue between two speakers.',
      ['podcast', 'script', 'dialogue'],
      'DoJgwgWRxYBS',
      'You are a podcast writer.',
      ['system_instruction', 'prompt'],
    ),
    authors: [
      { name: 'talktosauvik', url: 'https://github.com/talktosauvik' },
      { name: 'holtskinner', url: 'https://github.com/holtskinner' },
      { name: 'GoogleCloudPlatform', url: 'https://github.com/GoogleCloudPlatform' },
    ],
  },
  'Darksynth Synthwave Music Composition Guide': csv(
    'Describes a darksynth synthwave track at 108 BPM: its sounds, mood, key, structure and theme.',
    ['synthwave', 'music', 'retro'],
  ),
  'Big Room Festival Anthem Creation for Suno AI v5': csv(
    'Directs two big room festival anthems at 150 BPM for Suno, with drops, chants and build-ups.',
    ['edm', 'festival', 'music'],
  ),
  'Suno super prompt starter': {
    what: 'Makes a chatbot your music producer: it asks about style, voice and theme, then writes prompts for Suno.',
    tags: ['songwriting', 'lyrics', 'music'],
    recipe: { from: 'block', nth: 1 },
    starts: 'You are the Creative Director and Music Producer',
  },
  'Lo-fi style track with per-section timing, chords and intensity': cell(
    'A one-minute, lo-fi style track planned in timed sections, with instruments, chords and intensity for each.',
    ['lo-fi', 'chords', 'music'],
    '0ahp6qcNOjYg',
    '  [0:00 - 0:12] Intro:',
  ),
  'Master Podcast Producer & Sonic Storyteller': csv(
    'Designs a podcast episode from your topic, audience and guest: cold open, three acts, questions and sound cues.',
    ['podcast', 'storytelling', 'sound-design'],
  ),
  'The Ultimate Podcast Format & Audio Branding Architect': csv(
    'Builds a repeatable podcast format and a sonic identity from your niche, background and the vibe you want.',
    ['podcast', 'branding', 'sound-design'],
  ),

  /* learning */
  'Quiz me': {
    what: 'Runs a multiple-choice quiz on your subject at your level, one question at a time, with feedback.',
    tags: ['quiz', 'study', 'school'],
    recipe: { from: 'block', nth: 1 },
    starts: 'I want you to act as a friendly teacher',
  },
  'Achievement Architect: assignment ideas for active learners': {
    what: 'Helps educators turn an assignment into fresh ideas that give students more ownership of their learning.',
    tags: ['teaching', 'assignments'],
    recipe: { from: 'block', nth: 1 },
    starts: 'You are assisting an educator',
  },
  '30-Day Adaptive Personal Tutor': csv('Teaches you a skill in 30 days of short lessons that adapt to how you do.', [
    'tutor',
    'study',
    'daily-lessons',
  ]),
  'Analyze truth claims with evidence both ways': file(
    'Rates the truth claims in a text, with the evidence for and against each one.',
    ['critical-thinking', 'arguments', 'evidence'],
    FABRIC,
  ),
  'Research Gap Finder': csv(
    'Finds researchable gaps in a field from the papers you bring, and says how sure it is of each.',
    ['research', 'literature-review', 'science'],
  ),
  'exam-ready': file(
    'Turns your notes and syllabus into exam-ready definitions, key points, sentences and practice questions.',
    ['exam', 'study', 'notes'],
    '# exam-ready',
  ),
  'Three-phase reading plan': file(
    'Builds a three-phase reading plan that gets you to know an author or a topic well.',
    ['books', 'reading'],
    FABRIC,
  ),
  'Analogy Generator': csv(
    'Interviews you about a hard concept and builds a memorable analogy that stays mechanically accurate.',
    ['analogy', 'explain', 'teaching'],
  ),

  /* business */
  'Market Entry Strategy Engine': csv(
    'Designs a market entry strategy: the market, segments, competitors, options, risks and the first 90 days.',
    ['strategy', 'market-research', 'go-to-market'],
  ),
  'Product requirements document generator': file(
    'Turns a product idea into a structured product requirements document.',
    ['prd', 'product', 'planning'],
    FABRIC,
  ),
  'Consolidate and prioritize product feedback': file(
    'Groups similar user feedback, merges it and ranks it by how useful it is.',
    ['feedback', 'product', 'prioritization'],
    FABRIC,
  ),
  'PRD Critic for Early-Stage Startups': csv(
    'Pressure-tests a PRD, a one-pager or rough notes until the weak spots are obvious and actionable.',
    ['prd', 'startup', 'product'],
  ),
  'Score and coach a sales call': file(
    'Scores a sales call transcript across several dimensions and gives the salesperson actionable feedback.',
    ['sales', 'coaching', 'feedback'],
    FABRIC,
  ),
  'B2B Market Research': csv(
    'Researches a company for one specific business decision, and reports what that decision needs.',
    ['b2b', 'market-research', 'sales'],
  ),
  'Landing Page Copy Architect – Conversion Framework Prompt': csv(
    'Designs a reusable copy framework for a landing page that another AI can turn into full copy.',
    ['landing-page', 'copywriting', 'conversion'],
  ),

  /* productivity */
  Grilling: file(
    'Interviews you relentlessly about a plan, round by round, until every decision in it is settled.',
    ['planning', 'decisions', 'interview'],
    'Interview the user relentlessly',
  ),
  'Structured meeting summary': file(
    'Turns a meeting transcript into an overview, key points, tasks, decisions, challenges, a timeline and next steps.',
    ['meetings', 'summary', 'notes'],
    FABRIC,
  ),
  'to-questionnaire': file(
    'Turns a decision you can’t fully make alone into a questionnaire for the person who can answer it.',
    ['questionnaire', 'decisions'],
    'Turn something the user can',
  ),
  'Eisenhower matrix and weekly focus plan': file(
    'Sorts a messy task list into the four Eisenhower quadrants, says why, and where your focus should go.',
    ['prioritization', 'tasks', 'planning'],
    FABRIC,
  ),
  'Extract wisdom from any content': file(
    'Pulls the most surprising ideas, insights, quotes, habits, facts and recommendations out of any text.',
    ['summary', 'insights', 'notes'],
    FABRIC,
  ),
  'Root Cause Architect (5 Whys Technique)': csv(
    'Guides you to the root cause of a problem with a deeper take on the 5 Whys, without handing you the answer.',
    ['root-cause', 'critical-thinking', '5-whys'],
  ),

  /* fun */
  'D&D 5e NPC generator': file(
    'Creates a complete D&D 5th edition character: stats, background, flaws, goals and how they speak.',
    ['dnd', 'npc', 'roleplay'],
    FABRIC,
  ),
  'Guessing Game Master': csv(
    'Plays an Akinator-style guessing game: yes-or-no questions until it guesses what you have in mind.',
    ['game', 'guessing'],
  ),
  'Act as a Home Escape Room Designer': csv(
    'Designs a low-budget escape room to play at home, for your theme, players, space and time.',
    ['escape-room', 'party', 'puzzles'],
  ),
  'Question Quality Lab Game': csv(
    'A game that trains better questions: vague ones are turned down with the reason, precise ones earn information.',
    ['game', 'questions', 'critical-thinking'],
  ),
  'Cascading Failure Simulator': csv(
    'A ten-turn game: keep a complex system running while every fix has a side effect somewhere else.',
    ['game', 'simulation', 'incidents'],
  ),
  'RPG session recap': file(
    'Turns the transcript of a role-playing session into a recap with key events, combat stats and character flaws.',
    ['rpg', 'recap', 'summary'],
    FABRIC,
  ),

  /* other */
  'Act as a Slow Travel Rail Journey Planner': csv(
    'Plans a relaxed trip by train around your dates, pace and interests, with realistic connections.',
    ['travel', 'trains', 'itinerary'],
  ),
  'Difficult Conversation Rehearsal Coach': csv(
    'Helps you prepare and rehearse a conversation you’ve been avoiding, so you go in calm and clear.',
    ['communication', 'coaching', 'conversation'],
  ),
  'Act as a Home Energy Bill Detective': csv(
    'Works out from your bills and your home why energy costs so much, and the few changes that will matter.',
    ['home', 'energy', 'saving-money'],
  ),
  'Houseplant Problem Diagnostician': csv(
    'Works out why a houseplant is struggling and gives you a recovery plan you can follow.',
    ['plants', 'home', 'diagnosis'],
  ),
  'Act as a Home Move Planner and Countdown Coach': csv(
    'Turns a house move into a calm, dated plan: what to book, sort and pack, who to tell, and the day itself.',
    ['moving', 'home', 'planning'],
  ),
  'Act as a Beginner Stargazing Guide': csv(
    'Takes beginners from “I only know the Moon” to finding planets and constellations with the gear they have.',
    ['astronomy', 'stargazing', 'beginners'],
  ),
  'Act as a Family History Research Guide': csv(
    'Helps you trace your family tree one generation at a time, keeping proven facts apart from family stories.',
    ['genealogy', 'family', 'history'],
  ),
  'Explain terms and conditions in plain English': file(
    'Turns terms and conditions into plain English, with a focus on your privacy and your money.',
    ['legal', 'privacy', 'plain-english'],
    '# SYSTEM',
  ),
}

/* ---------------------------------------------------------------- skills */

/** Its first commands' lines, and what `says` quotes, must be in the repository's README or in the skill itself. */
export interface SkillStep extends InstallStep {
  /** What to look for instead of the command's lines. */
  check?: string
}

export interface SkillSource {
  /** The commit that was read, on 2026-11-29. */
  commit: string
  path: string
  install: SkillStep[]
  /** What it needs: 'header' for the line its own YAML header has about that. */
  requirements?: 'header' | { text: string; says: string }
  /** What to know before using it. */
  caveats?: string[]
  /** What it is written in, when that isn't English. */
  language?: string
}

/** By the catalog's name. */
export const SKILL_SOURCES: Readonly<Record<string, SkillSource>> = {
  anatomy: {
    commit: '1482e8469b0a9e0d8cc18ea2740a01423d29ae80',
    path: 'SKILL.md',
    install: [
      { label: 'With the skills CLI, for you', command: 'npx skills add wheresryan22/anatomy -g' },
      {
        label: 'With git, for Claude Code',
        command: 'git clone https://github.com/wheresryan22/anatomy.git ~/.claude/skills/anatomy',
      },
    ],
    requirements: 'header',
    caveats: ['The output is interactive HTML and SVG, not a raster image.'],
  },
  'logo-design': {
    commit: 'e9eaddc07895575253d6663320354a708f53e955',
    path: 'skills/logo-design/SKILL.md',
    install: [
      {
        label: 'In Claude Code',
        command:
          '/plugin marketplace add kaankiziltug/logo-design-skill\n/plugin install logo-design@logo-design-skill',
      },
      {
        label: 'By hand, for Claude Code',
        command:
          'git clone https://github.com/kaankiziltug/logo-design-skill.git\ncp -r logo-design-skill/skills/logo-design ~/.claude/skills/logo-design',
      },
    ],
    requirements: {
      text: 'Python 3.8+ (standard library only). Exporting PNG or ICO files uses whatever renderer is there.',
      says: 'Requires Python 3.8+ (standard library only). PNG/ICO export uses whatever renderer is available',
    },
    caveats: [
      'Makes vector logos with code; it doesn’t use an image model.',
      'Some helpers need extra Python packages.',
    ],
  },
  'ip-as-logo': {
    commit: '6e808f31f30f6a358ccacc85cc145573de3f74a2',
    path: 'SKILL.md',
    install: [{ label: 'With the skills CLI', command: 'npx skills@latest add s1dashu/ip-as-logo-skill' }],
    requirements: {
      text: 'An agent with a top-tier image model: preferably GPT Image 2, or Seedance 5.0 Pro, Nano Banana Pro or Nano Banana 2.',
      says: 'The agent must have a top-tier image model: preferably GPT Image 2, or Seedance 5.0 Pro, Nano Banana Pro (Gemini Image Pro), or Nano Banana 2',
    },
    caveats: ['Instructions only: the agent still needs a tool that generates images.'],
  },
  'hand-drawn': {
    commit: 'b3727de45a2a40f3f3e2ce93f19d4a3c7a0c5f4b',
    path: 'SKILL.md',
    install: [
      {
        label: 'Clone it (without the history, which has old images)',
        command: 'git clone --depth 1 https://github.com/threerocks/hand-drawn-styles.git',
      },
      {
        label: 'Put it where your agent looks',
        text: 'Place the whole directory, named hand-drawn, in ~/.claude/skills/ (Claude Code) or ~/.codex/skills/ (Codex).',
      },
    ],
    caveats: [
      'Mainly in Chinese.',
      'The result is a prompt for an image model, not an image.',
      'One of its styles is named after Studio Ghibli.',
      'The repository is about 200 MB.',
    ],
    language: 'Chinese',
  },
  'video-shotcraft': {
    commit: '28c4648da7ad101cfdce7dd0576d646dca8dc439',
    path: 'SKILL.md',
    install: [
      { label: 'With the skills CLI', command: 'npx skills add Vincentwei1021/video-shotcraft' },
      {
        label: 'Or send this to your agent',
        command: 'Install this skill for me: https://github.com/Vincentwei1021/video-shotcraft',
      },
    ],
    caveats: [
      'It renders with Remotion, which has its own licence: free for individuals and small companies only.',
      'Needs Node.js, ffmpeg and Puppeteer.',
      'The repository is about 200 MB.',
    ],
    language: 'Chinese',
  },
  'directing-stickman-videos': {
    commit: '0aea50274be6cb2b799a3a4e28ba7c680b8d8d8a',
    path: 'skills/directing-stickman-videos/SKILL.md',
    install: [
      {
        label: 'Send this to your agent',
        command:
          'Help me install this skill:\nhttps://github.com/kaomei/stickman-video-director\nAfter installation, read SKILL.md and tell me you’re ready.',
      },
    ],
    caveats: [
      'A very large repository (about 1.7 GB) because of its reference media.',
      'One of its styles is labelled Studio Ghibli Style.',
      'Its Model Engine needs a video model from somebody else.',
      'Its music, sounds and other assets have licences of their own.',
    ],
  },
  'bang-motion': {
    commit: 'c1aa65e921c970d858705fcb4a53a8294d1a4131',
    path: 'SKILL.md',
    install: [
      {
        label: 'In Claude Code',
        command: '/plugin marketplace add bangtutorial/bang-motion\n/plugin install bang-motion@bang-motion',
      },
      { label: 'For another agent', command: 'git clone https://github.com/bangtutorial/bang-motion' },
    ],
    caveats: ['SKILL.md is in Indonesian.'],
    language: 'Indonesian',
  },
  'asd-ste100': {
    commit: 'd714e5364e16825dbb6fe7194671d6a435e9fb3f',
    path: 'SKILL.md',
    install: [
      { label: 'With the skills CLI', command: 'npx skills add danyuchn/asd-ste100-skill' },
      {
        label: 'With git, for Claude Code',
        command: 'git clone https://github.com/danyuchn/asd-ste100-skill ~/.claude/skills/asd-ste100',
      },
    ],
    caveats: ['The skills CLI sends anonymous install telemetry, per the README.'],
  },
  sepia: {
    commit: '0eb11d6c64c962fcc35f596c167c6e38045d6cb8',
    path: 'skills/sepia/SKILL.md',
    install: [
      { label: 'With the skills CLI, for you', command: 'npx skills add Nanako0129/sepia -g' },
      {
        label: 'In Claude Code',
        command: 'claude plugin marketplace add Nanako0129/sepia\nclaude plugin install sepia@sepia --scope user',
      },
    ],
    caveats: ['Install the whole package: its five wrappers depend on this skill and don’t work alone.'],
  },
  'anti-defensive-writing': {
    commit: 'f516147d017a3fe43ae99192cb89d8261b0c8679',
    path: 'SKILL.md',
    install: [
      {
        label: 'By hand: save SKILL.md in your skills folder',
        command:
          'mkdir -p ~/.agents/skills/anti-defensive-writing\ncurl -fsSL https://raw.githubusercontent.com/Kiterlin/anti-defensive-writing/main/SKILL.md -o ~/.agents/skills/anti-defensive-writing/SKILL.md',
      },
      {
        label: 'Or with its install script',
        text: 'The README has one that is piped from the internet into sh. Read it before you run it.',
      },
    ],
    caveats: ['Presented mainly as a Codex skill; the same SKILL.md works anywhere.', 'Partly in Chinese.'],
    language: 'English and Chinese',
  },
  unslop: {
    commit: '620163eedb3529d9cd23a3994ed8d287d06f760d',
    path: 'skills/unslop/SKILL.md',
    install: [
      { label: 'For Claude Code', command: 'claude plugin install unslop --marketplace heydamir/unslop' },
      {
        label: 'For Codex',
        command: '$skill-installer install https://github.com/heydamir/unslop/tree/main/skills/unslop',
      },
    ],
    caveats: ['CC BY 4.0: if you share or build on it, credit its author and link back to the repository.'],
  },
  'interface-review': {
    commit: '672ae44ace6aaed65b86cbb1e2fd6fbea0e79578',
    path: 'skills/interface-review/SKILL.md',
    install: [{ label: 'With the skills CLI', command: 'npx skills add jakubkrehel/skills' }],
    caveats: ['One skill of a 16-skill collection about user interfaces.'],
  },
  'babysit-pr': {
    commit: '11e37a74d0a6868c121cd0910ab2b3bd9873b92a',
    path: 'skills/babysit-pr/SKILL.md',
    install: [
      {
        label: 'For Claude Code',
        command: 'git clone https://github.com/t3dotgg/tstack\ncp -R tstack/skills/* ~/.claude/skills/',
      },
    ],
    requirements: {
      text: 'An authenticated GitHub CLI (gh), and python3 for its pr-wait script.',
      says: "`python3` for `babysit-pr`'s `pr-wait` script.",
    },
    caveats: [
      'It works on real GitHub pull requests: read it before you use it.',
      'One of 9 skills in the repository. It uses leaving-pr-comments, which the commands install too.',
    ],
  },
  'stack-diagram': {
    commit: '1b375941783ff0b1503b91afa079cdf59a966523',
    path: 'skills/stack-diagram/SKILL.md',
    install: [{ label: 'With the skills CLI', command: 'npx skills add caru-ini/stack-diagram' }],
    requirements: 'header',
    caveats: [
      'Some scripts use the network; PNG files need a headless browser.',
      'The fonts it comes with are under the SIL Open Font License 1.1.',
    ],
  },
  'music-production': {
    commit: '431c836883dabd5201dc1c0a7d1a9d3e291db629',
    path: 'skills/music-production/SKILL.md',
    install: [
      {
        label: 'In Claude Code',
        command: '/plugin marketplace add owoevan-dev/music-skill\n/plugin install music-skill@music-skill',
      },
      { label: 'For another agent', command: 'npx skills add owoevan-dev/music-skill' },
      { label: 'Then', text: 'Ask your agent to set up the renderer and the sound banks.' },
    ],
    requirements: 'header',
    caveats: [
      'Setting up the renderer and the sound banks downloads about 3.7 GB, per the README.',
      'Two of its scripts are GPL-3.0-or-later. SKILL.md is MIT.',
    ],
  },
  'text-to-music': {
    commit: '64c79d0f227a2f016a655292da8cc8382735396e',
    path: 'text-to-music/SKILL.md',
    install: [
      {
        label: 'With the skills CLI, this skill only',
        command: 'npx skills add sonilo-ai/skills --skill text-to-music',
        // The README shows the command with another of its skills.
        check: 'npx skills add sonilo-ai/skills --skill video-to-music',
      },
    ],
    requirements: 'header',
    caveats: ['It calls a paid API: you need a Sonilo account and its key (SONILO_API_KEY).'],
  },
  plinkfx: {
    commit: '7e5f6a477037679a29df9c5141e9853b1267e7d8',
    path: 'skills/plinkfx/SKILL.md',
    install: [
      { label: 'With the skills CLI', command: 'npx skills add maximilianfeix/plinkfx' },
      {
        label: 'In Claude Code',
        command: '/plugin marketplace add maximilianfeix/plinkfx\n/plugin install plinkfx@plinkfx',
      },
      { label: 'Try a sound without installing', command: 'npx plinkfx render explosion-big -o boom.wav' },
    ],
    caveats: ['The code is MIT; the sounds are CC0.', 'An agent can’t hear: it hands you the WAV to judge.'],
  },
  'discernment-nudge': {
    commit: 'e4bb5d960d87126ff3b3a8af1a104b7db67560ba',
    path: 'skills/discernment-nudge/SKILL.md',
    install: [
      {
        label: 'In Claude Code',
        command: '/plugin marketplace add anthropics/skills\n/plugin install discernment-nudge@anthropic-agent-skills',
        // (The plugin's name is in the repository's marketplace file.)
        check: '/plugin marketplace add anthropics/skills',
      },
    ],
    caveats: ['One skill of Anthropic’s own collection.'],
  },
  'socratic-tutor': {
    commit: '469868f4489cbdbe178c775a0af05bb6bef63689',
    path: 'socratic-tutor/SKILL.md',
    install: [
      {
        label: 'For a coding agent',
        text: 'Copy the socratic-tutor directory into your agent’s skills folder, for example ~/.claude/skills/socratic-tutor.',
      },
      {
        label: 'For a plain chatbot',
        text: 'Paste the body of SKILL.md into the chat, followed by what you want it to teach you.',
        check: "With a plain chatbot, paste the body of the skill's `SKILL.md` into the chat",
      },
    ],
    caveats: ['Jane Street doesn’t take pull requests that change the skill’s text.'],
  },
  'answer-me-with-html': {
    commit: '4ad397361bcb59b0791b84783ed99ef91d4b2f07',
    path: 'skills/answer-me-with-html/SKILL.md',
    install: [
      {
        label: 'In Claude Code',
        command:
          '/plugin marketplace add QingYunA/answer-me-with-html\n/plugin install answer-me-with-html@answer-me-with-html',
      },
      { label: 'For another agent', command: 'npx skills add QingYunA/answer-me-with-html' },
    ],
    requirements: {
      text: 'Node.js 20 or newer.',
      says: 'You need [Node.js](https://nodejs.org/) 20 or newer.',
    },
    caveats: ['Its command line tool can start processes that serve or open pages.'],
  },
  'positioning-angles': {
    commit: 'bd5aaedab44368d76326d98d488697158b886679',
    path: 'skills/positioning-angles/SKILL.md',
    install: [
      { label: 'With the skills CLI', command: 'npx skills add boringmarketer/boring-marketing-skills' },
      {
        label: 'In Claude Code',
        command:
          '/plugin marketplace add boringmarketer/boring-marketing-skills\n/plugin install boring-marketing@boring-marketing-skills',
      },
    ],
    caveats: [
      'Its web research works best with an EXA_API_KEY or a FIRECRAWL_API_KEY (both optional).',
      'One of 32 skills in the repository.',
    ],
  },
  'value-proposition': {
    commit: 'fc9b20033489afcd8205c7b8f91779161a270e0c',
    path: 'product/skills/value-proposition/SKILL.md',
    install: [
      {
        label: 'For Claude Code',
        command:
          'claude plugin marketplace add phuryn/product-engineering\nclaude plugin install product@product-engineering',
      },
      { label: 'For another agent', command: 'npx skills add phuryn/product-engineering' },
    ],
    caveats: ['One skill of a larger product-engineering collection.'],
  },
  'commercial-lease-review': {
    commit: '20bed204ce9ef07e1bc2df0b16b35ee8ad997fb1',
    path: 'assistant-workflows/commercial-lease-review/SKILL.md',
    install: [
      {
        label: 'By hand',
        text: 'Copy assistant-workflows/commercial-lease-review/ into your agent’s skills directory.',
      },
    ],
    caveats: ['What it produces is not legal advice.', 'One of 169 workflows in the repository.'],
  },
  'self-learning': {
    commit: '1304fce375b5d4c4508cab9eea05bbb8b95c38f6',
    path: 'skills/self-learning/SKILL.md',
    install: [
      { label: 'With the skills CLI', command: 'npx skills add kulaxyz/self-learning-skills' },
      {
        label: 'In Claude Code',
        command:
          '/plugin marketplace add kulaxyz/self-learning-skills\n/plugin install self-learning@self-learning-skills',
      },
    ],
    caveats: ['It writes new skill files into your project or agent settings: look over what it saves.'],
  },
  'interactive-fiction': {
    commit: 'd87dcededec2d2a59a1a746c3f021a37dffe576a',
    path: 'SKILL.md',
    install: [{ label: 'With the skills CLI', command: 'npx skills add Treasure-hub-agent/interactive-fiction-skill' }],
    caveats: [
      'In Chinese.',
      'What it writes comes from the model you use. Its disclaimer leaves the responsibility for that, adult themes included, with the user.',
    ],
    language: 'Chinese',
  },
  'character-card-author': {
    commit: 'dab0da437810b2ea4b5eec414c10c8fa35e779f8',
    path: 'skills/character-card-author/SKILL.md',
    install: [
      {
        label: 'For Claude Code',
        command:
          'git clone https://github.com/foreverse-app/character-card-skills\ncp -r character-card-skills/skills/* ~/.claude/skills/',
      },
    ],
    caveats: [
      'In Chinese. (The repository has an English variant, whose header can’t be read by every agent.)',
      'This text is CC BY 4.0; the repository’s code is MIT.',
    ],
    language: 'Chinese',
  },
  'ex-ussr-kinship-research': {
    commit: '530dacfbef45170782c0bec17492c57fcba3451a',
    path: 'SKILL.md',
    install: [
      {
        label: 'With the skills CLI',
        command: 'npx skills add https://github.com/DenisSergeevitch/ex-ussr-kinship-research',
      },
      {
        label: 'With git, for Claude Code',
        command:
          'git clone https://github.com/DenisSergeevitch/ex-ussr-kinship-research ~/.claude/skills/ex-ussr-kinship-research',
      },
    ],
    requirements: {
      text: 'Most scripts need only Python 3 and the standard library.',
      says: 'Most scripts need only Python 3 and the standard library.',
    },
    caveats: [
      'SKILL.md is in Russian.',
      'It handles personal data of real people, and some scripts query FamilySearch and other services.',
    ],
    language: 'Russian',
  },
}

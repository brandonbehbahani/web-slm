import { buildInstructions } from '../prompt';
import type { KnowledgeEntry, KnowledgePack } from '../types';

/**
 * Brandon Behbahani's portfolio facts.
 *
 * Every statement here comes from `src/data/` in the brandonbehbahani.github.io
 * repository (profile.ts, capabilities.ts, experience.ts, projects.ts). When that
 * data changes, update this file to match. Do not add facts that are not there.
 */

const PORTFOLIO_URL = 'https://brandonbehbahani.github.io/';
const PORTFOLIO_LINK = { label: 'Portfolio', href: PORTFOLIO_URL };
/** `links.live` of a case study. The path is relative to the site there. */
const liveDemo = (path: string) => ({ label: 'Live demo', href: `${PORTFOLIO_URL}demos/${path}/` });

const profileEntries: KnowledgeEntry[] = [
  {
    id: 'profile',
    category: 'profile',
    title: 'About Brandon Behbahani',
    summary:
      'Brandon Behbahani is a Software Developer & IT Systems Specialist based in Miami, with experience spanning mission-critical election systems, SQL & web platforms, AWS cloud infrastructure, and Solidity smart contracts.',
    details: [
      'Focus areas: IT & Systems Support, AWS Cloud Infrastructure, Full-Stack & SQL Development, Web3 & Smart Contracts',
      'Location: Miami, FL · South Florida & Remote',
      'Open to Software Developer & IT Specialist roles',
    ],
    aliases: ['who is', 'about brandon', 'bio', 'background', 'introduce', 'summary', 'what does brandon do'],
    tags: ['profile', 'role', 'developer', 'technician', 'specialist', 'overview'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'location',
    category: 'profile',
    title: 'Location',
    summary: 'Brandon is based in Miami, FL, and works across South Florida and remotely.',
    aliases: ['location', 'located', 'based', 'where does brandon live', 'remote', 'relocate', 'work remotely'],
    tags: ['city', 'miami', 'florida', 'live', 'where', 'onsite', 'hybrid'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'availability',
    category: 'availability',
    title: 'Availability',
    summary: 'Yes. Brandon is open to Software Developer & IT Specialist roles, in South Florida or remote.',
    details: ['Best next step: email brandonbehbahani@gmail.com or call (786) 816-5919'],
    aliases: [
      'available', 'availability', 'for hire', 'hire', 'hiring', 'open to work', 'open to roles',
      'looking for work', 'looking for a job', 'job opportunities', 'freelance work',
    ],
    tags: ['job', 'role', 'position', 'recruiter', 'opportunity', 'contract', 'employment', 'interview'],
    links: [
      { label: 'Email', href: 'mailto:brandonbehbahani@gmail.com' },
      { label: 'LinkedIn', href: 'https://www.linkedin.com/in/brandon-behbahani-1bab9b110/' },
    ],
  },
  {
    id: 'contact',
    category: 'contact',
    exact: true,
    title: 'Contact & Links',
    summary: 'You can reach Brandon by email at brandonbehbahani@gmail.com or by phone at (786) 816-5919.',
    details: [
      'GitHub: [@brandonbehbahani](https://github.com/brandonbehbahani)',
      'LinkedIn: [/in/brandon-behbahani](https://www.linkedin.com/in/brandon-behbahani-1bab9b110/)',
      'X (Twitter): [@komron3301](https://x.com/komron3301)',
    ],
    aliases: [
      'contact', 'email', 'phone', 'phone number', 'reach', 'get in touch', 'call', 'message brandon',
      'github', 'linkedin', 'twitter', 'social', 'socials', 'social media',
    ],
    tags: ['links', 'x', 'handle', 'profile', 'connect', 'talk', 'schedule'],
    links: [
      { label: 'Email', href: 'mailto:brandonbehbahani@gmail.com' },
      { label: 'Call', href: 'tel:+17868165919' },
      { label: 'GitHub', href: 'https://github.com/brandonbehbahani' },
      { label: 'LinkedIn', href: 'https://www.linkedin.com/in/brandon-behbahani-1bab9b110/' },
      { label: 'X', href: 'https://x.com/komron3301' },
      PORTFOLIO_LINK,
    ],
  },
];

const skillEntries: KnowledgeEntry[] = [
  {
    id: 'skills-overview',
    category: 'skills',
    title: 'Skills Overview',
    summary: "Brandon's skills cover four areas: IT & systems, AWS cloud, full-stack & data, and Web3 & systems programming.",
    details: [
      '**IT & Systems:** hardware & software diagnostics, network configuration, data integrity & sync verification, technical support & training',
      '**Cloud & Infra:** AWS VPC, EC2 / ALB / Auto Scaling, RDS & Secrets Manager, IAM & SSM, CloudFormation & CodePipeline',
      '**Full-Stack & Data:** JavaScript & TypeScript, React / Next.js / Vite, SQL, Python, WordPress & Firebase',
      '**Web3 & Systems:** Solidity & OpenZeppelin, Foundry & Hardhat, ERC-20 / ERC-1155, Rust / Axum / SQLite',
    ],
    aliases: [
      'skills', 'skill set', 'capabilities', 'tech stack', 'technologies', 'programming languages',
      'languages', 'what can brandon do', 'strengths', 'expertise',
    ],
    tags: ['stack', 'tools', 'abilities', 'services', 'technical'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'skills-it',
    category: 'skills',
    title: 'IT & Systems Support',
    summary:
      'Brandon has hands-on technical support experience in high-stakes environments, from deploying and troubleshooting proprietary county election hardware to verifying secure field-to-central data synchronization.',
    details: [
      'Hardware & software diagnostics and network configuration',
      'Data integrity & sync verification',
      'Security & chain-of-custody compliance',
      'Technical support & training',
    ],
    context: ['Working standard: strict compliance with security protocols, clear documentation, and calm under pressure.'],
    aliases: ['it support', 'it experience', 'it skills', 'it background', 'it and systems', 'systems support', 'tech support', 'technical support', 'help desk', 'troubleshooting'],
    tags: ['it', 'hardware', 'network', 'networking', 'diagnostics', 'support', 'systems', 'operations', 'field'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'skills-aws',
    category: 'skills',
    title: 'AWS & Cloud Experience',
    summary:
      "Brandon's AWS experience is practical multi-tier cloud architecture, grounded in Miami Dade College cloud coursework and the Café Shop capstone: Multi-AZ VPCs, automated scaling, and least-privilege IAM.",
    details: [
      'Networking & compute: VPC, subnets, NACLs, EC2, ALB, Auto Scaling',
      'Data & security: Amazon RDS, Secrets Manager, least-privilege IAM, zero-SSH access via SSM',
      'Automation: CloudFormation & CodePipeline',
      'Capstone: co-authored the Multi-AZ Café Shop AWS Cloud Infrastructure Guide & SOPs',
    ],
    context: ['Working standard: private-by-default networking, zero-SSH access via SSM, and repeatable runbooks.'],
    aliases: ['aws', 'aws experience', 'aws and cloud', 'aws cloud', 'cloud', 'cloud experience', 'cloud infrastructure', 'amazon web services', 'devops'],
    tags: ['infrastructure', 'vpc', 'ec2', 'rds', 'iam', 'cloudformation', 'codepipeline', 'ssm', 'architecture', 'security'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'skills-fullstack',
    category: 'skills',
    title: 'Full-Stack & SQL Development',
    summary:
      'Brandon builds responsive web applications, optimizes WordPress and front-end performance, and manages SQL inventory databases and real-time Firebase backends from specification through deployment.',
    details: [
      'JavaScript (ES6+) & TypeScript',
      'React / Next.js / Vite',
      'SQL & database administration',
      'Python & automation scripts',
      'WordPress & Firebase',
    ],
    context: ['Working standard: clean data validation, responsive UX across devices, and maintainable code.'],
    aliases: ['full stack', 'fullstack', 'web development', 'web developer', 'front end', 'frontend', 'back end', 'backend', 'react', 'next.js', 'typescript', 'javascript', 'sql', 'python', 'wordpress', 'databases'],
    tags: ['web', 'vite', 'nextjs', 'firebase', 'database', 'automation', 'data', 'development'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'skills-web3',
    category: 'skills',
    title: 'Web3 & Systems Programming',
    summary:
      'Brandon has a long-running independent focus on EVM smart contracts (Solidity, ERC-20/ERC-1155, bonding curves, DAOs), alongside lower-level Rust experimentation with encrypted peer-to-peer networking.',
    details: [
      'Solidity & OpenZeppelin',
      'Foundry & Hardhat testing',
      'ERC-20 / ERC-1155 & bonding curves',
      'Rust / Axum / SQLite',
      'Cryptography & P2P basics',
    ],
    context: ['Working standard: Checks-Effects-Interactions patterns, unit-tested math invariants, and explicit error handling.'],
    aliases: ['web3', 'blockchain', 'smart contracts', 'smart contract', 'solidity', 'crypto', 'ethereum', 'evm', 'rust', 'systems programming'],
    tags: ['foundry', 'hardhat', 'openzeppelin', 'dao', 'cryptography', 'p2p', 'erc-20', 'erc-1155'],
    links: [PORTFOLIO_LINK],
  },
];

const experienceEntries: KnowledgeEntry[] = [
  {
    id: 'experience-overview',
    category: 'experience',
    exact: true,
    title: 'Work Experience Overview',
    summary: 'Brandon has worked across teaching, county election systems, web & data, and freelance software development.',
    details: [
      '**Whizara** — Programming Instructor (seasonal), Jun 2025 – Present',
      '**Miami-Dade County, Dept. of Elections** — Voter Equipment Technician (seasonal), Aug 2022 – Dec 2025',
      '**Gol Pumps** — Web Developer & Data Specialist, Jul 2020 – Apr 2021',
      '**Self-Employed** — Freelance Software Developer, May 2018 – Present',
    ],
    aliases: ['experience', 'work experience', 'work history', 'job history', 'career', 'resume', 'cv', 'employment history', 'previous jobs', 'where has brandon worked'],
    tags: ['jobs', 'employers', 'roles', 'history', 'worked', 'companies'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'experience-whizara',
    category: 'experience',
    title: 'Programming Instructor at Whizara',
    summary:
      'Since Jun 2025, Brandon has led part-time and summer programming and game development courses for middle school students at Whizara in Miami, FL (seasonal).',
    details: [
      'Teaches core and intermediate programming logic, Python, JavaScript, and game development fundamentals',
      'Guides students through the full software lifecycle, from logic design through debugging and final delivery',
      'Maintains attendance and progress records and gives clear technical feedback to parents and administration',
    ],
    aliases: ['whizara', 'instructor', 'teaching', 'teacher', 'teach', 'current job'],
    tags: ['students', 'education', 'mentorship', 'curriculum', 'python', 'javascript', 'game'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'experience-elections',
    category: 'experience',
    title: 'Voter Equipment Technician at Miami-Dade County Elections',
    summary:
      'From Aug 2022 to Dec 2025, Brandon managed field deployment, diagnostics, and secure data operations for election hardware and software at the Miami-Dade County Dept. of Elections (seasonal).',
    details: [
      'Deployed, configured, and maintained proprietary election hardware and secure software systems across critical election cycles',
      'Oversaw secure data transmission between field equipment and central county databases under strict chain-of-custody protocols',
      'First point of contact for rapid-response on-site hardware and software troubleshooting',
    ],
    aliases: ['election', 'elections', 'election systems', 'voter equipment', 'voting', 'miami-dade county', 'county', 'government'],
    tags: ['technician', 'hardware', 'compliance', 'chain-of-custody', 'diagnostics', 'it', 'voter'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'experience-gol-pumps',
    category: 'experience',
    title: 'Web Developer & Data Specialist at Gol Pumps',
    summary:
      'From Jul 2020 to Apr 2021, Brandon maintained web systems and large-scale SQL inventory records at Gol Pumps in Miami, FL.',
    details: [
      'Improved site load performance and mobile responsiveness through WordPress theme optimization and asset management',
      'Used SQL to maintain and reconcile large-scale inventory databases against physical stock',
      'Debugged and streamlined front-end interfaces and forms to reduce data-entry errors',
    ],
    aliases: ['gol pumps'],
    tags: ['sql', 'wordpress', 'inventory', 'web', 'data', 'storefront'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'experience-freelance',
    category: 'experience',
    title: 'Freelance Software Developer',
    summary:
      'Since May 2018, Brandon has designed, built, and troubleshot custom web applications, Solidity smart contracts, and technical prototypes for clients and independent projects.',
    details: [
      'Develops custom web interfaces and EVM smart contracts using Hardhat and Foundry',
      'Translates client business needs into technical specifications and delivers working software end-to-end',
      'Provides ongoing technical consulting, systems troubleshooting, and iterative feature updates',
    ],
    aliases: ['freelance', 'freelancer', 'self-employed', 'consulting', 'clients', 'client work'],
    tags: ['solidity', 'web', 'consultant', 'contractor', 'prototype'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'education-mdc',
    category: 'education',
    title: 'Education: Miami Dade College',
    summary:
      'Brandon completed Cloud Infrastructure & Systems coursework at Miami Dade College (2026), including the CTS2960 AWS Infrastructure Capstone.',
    details: [
      'CTS2375 · Cloud Infrastructure & Services',
      'CTS2960 · AWS Infrastructure Capstone',
      'AWS SAA Preparation Track',
      'Hands-on AWS labs, and co-author of the Team #1 Multi-AZ Café Shop AWS Cloud Infrastructure Guide & Standard Operating Procedures',
    ],
    context: ['The AWS SAA item is a preparation track. The portfolio does not list a completed AWS certification or a degree.'],
    aliases: ['education', 'college', 'school', 'university', 'degree', 'study', 'studied', 'coursework', 'miami dade college', 'mdc', 'capstone', 'certification', 'certifications', 'certified', 'aws certified', 'aws certification'],
    tags: ['courses', 'cts2375', 'cts2960', 'saa', 'aws', 'cloud', 'academic', 'certificate'],
    links: [PORTFOLIO_LINK],
  },
];

const projectEntries: KnowledgeEntry[] = [
  {
    id: 'projects-overview',
    category: 'project',
    exact: true,
    title: 'Projects Overview',
    summary: "Brandon's portfolio features six projects across cloud, full-stack, systems, and Web3:",
    details: [
      '**Café Shop** (2026) — Multi-AZ AWS infrastructure & SOPs',
      '**TidepoolHub** (2026) — ERC-1155 bonding curve protocol in Solidity',
      '**Hearth** (2026) — encrypted Tor onion messaging server in Rust',
      '**Place Brush** (2026, active build) — real-time geolocation map canvas',
      "**MavinDAO** (2022) — creator subDAO platform from Miami Hack Week '22",
      '**BreadCrumbMiami** (2022) — GPS proximity messaging app',
    ],
    aliases: ['projects', 'project', 'top projects', 'what has brandon built', 'built', 'portfolio', 'case studies', 'best work', 'show me work'],
    tags: ['apps', 'builds', 'work', 'made', 'created', 'open source', 'repositories', 'repos'],
    links: [PORTFOLIO_LINK, { label: 'GitHub', href: 'https://github.com/brandonbehbahani' }],
  },
  {
    id: 'project-cafe-shop',
    category: 'project',
    title: 'Café Shop — Multi-AZ AWS Infrastructure & SOPs',
    summary:
      'Café Shop (2026) is a multi-tier AWS cloud architecture with Standard Operating Procedures, designed for high availability, private database isolation, and automated deployments. It was an MDC CTS2960 capstone.',
    details: [
      'Multi-AZ VPC: public Application Load Balancer subnets, private EC2 (Amazon Linux 2023 LAMP) and private RDS subnets, protected by Security Groups, NACLs, and AWS WAF',
      'Zero-SSH administration via SSM Session Manager, least-privilege IAM, and Secrets Manager for database credentials',
      'Auto Scaling, CloudFormation, CodePipeline rollbacks, and Lambda + EventBridge + SNS automation',
      'Outcome: co-authored a guide & SOP manual aligned with all 6 pillars of the AWS Well-Architected Framework',
    ],
    context: [
      'Problem: a single public server creates single points of failure, exposes SSH and database ports, and leaves credential management and incident recovery ad hoc.',
      'Built by a 5-person team.',
      'Stack: AWS VPC, EC2 & Auto Scaling, Amazon RDS, IAM & Secrets Manager, CloudFormation, CodePipeline, SSM Session Manager, CloudWatch.',
    ],
    aliases: ['cafe shop', 'cafe', 'coffee shop', 'aws project', 'aws capstone', 'cloud project'],
    tags: ['aws', 'cloud', 'infrastructure', 'vpc', 'ec2', 'rds', 'cloudformation', 'capstone', 'well-architected', 'sop'],
    links: [PORTFOLIO_LINK],
  },
  {
    id: 'project-tidepool-hub',
    category: 'project',
    title: 'TidepoolHub — ERC-1155 Bonding Curve Protocol',
    summary:
      'TidepoolHub (2026) is a singleton Solidity ERC-1155 bonding-curve hub backed by USDC collateral, with fixed-point curve math and 23 Foundry tests.',
    details: [
      'Linear bonding curve P(s) = M·s using 1e18 WAD fixed-point arithmetic and an iterative integer square root',
      'Built on OpenZeppelin v5 (ERC1155, SafeERC20, ReentrancyGuard) with custom errors and reserve-capped sell refunds',
      'Quote functions kept strictly aligned with the buy() and sell() execution paths',
      'Tests cover buy/sell math identities, partial-sell reserve accounting, dust-revert safety, and event emissions',
    ],
    context: [
      'Problem: early ERC-1155 bonding-curve prototypes suffered from rounding/dust edge cases, missing collateral accounting, and inconsistent buy/sell pricing math.',
      'Stack: Solidity 0.8.20, Foundry, OpenZeppelin v5, ERC-1155, SafeERC20, fixed-point math.',
    ],
    aliases: ['tidepoolhub', 'tidepool hub', 'tidepool', 'bonding curve', 'solidity project', 'web3 project', 'blockchain project'],
    tags: ['solidity', 'erc-1155', 'usdc', 'foundry', 'openzeppelin', 'web3', 'defi', 'smart contract', 'protocol'],
    links: [{ label: 'TidepoolHub repo', href: 'https://github.com/brandonbehbahani/tidepool' }],
  },
  {
    id: 'project-hearth',
    category: 'project',
    title: 'Hearth — Encrypted Tor Onion Messaging Server',
    summary:
      'Hearth (2026) is a self-hosted Rust web chat and file-sharing node with an embedded Arti Tor hidden service, Ed25519 signing, and ChaCha20-Poly1305 encryption.',
    details: [
      'Async Rust server built with Axum, Tokio, and Askama that bootstraps its own .onion address through an embedded Arti Tor client',
      'Local SQLite storage via SQLx for peers, signed messages, and file blobs',
      'Auto-generated Ed25519 identity and encryption keys, with no central key server',
      'Outcome: a self-contained single-binary prototype',
    ],
    context: [
      'Problem: peer-to-peer private messaging typically requires manual Tor daemon setup, port forwarding, or third-party relay servers that store user metadata.',
      'Stack: Rust, Axum, Tokio, SQLx (SQLite), Arti (Tor), Ed25519, ChaCha20-Poly1305, Askama.',
    ],
    aliases: ['hearth', 'tor messenger', 'tor', 'onion', 'encrypted messaging', 'rust project'],
    tags: ['rust', 'axum', 'tokio', 'sqlite', 'arti', 'encryption', 'messaging', 'chat', 'privacy', 'p2p', 'server'],
    links: [{ label: 'Hearth repo', href: 'https://github.com/brandonbehbahani/hearth' }, liveDemo('hearth')],
  },
  {
    id: 'project-place-brush',
    category: 'project',
    title: 'Place Brush — Geolocation Collaborative Map Canvas',
    summary:
      'Place Brush (2026, active build) is a real-time, location-based map painting web app built with Leaflet, Firebase Firestore, App Check, and server-enforced security rules.',
    details: [
      'Vite + Tailwind CSS progressive web app that snaps GPS positions to a 0.0009-degree grid on a Leaflet map',
      'Firebase Authentication and App Check, with Firestore real-time synchronization',
      'Firestore Security Rules enforce ownership, coordinate types, and server timestamps, plus Stripe checkout integration',
    ],
    context: [
      'Problem: collaborative map applications face client-side tampering, coordinate drift, and concurrent write conflicts when multiple users paint shared geographic tiles.',
      'Stack: JavaScript (ES6+), Vite, Leaflet, Tailwind CSS, Firebase Auth, Cloud Firestore, App Check, Stripe.',
    ],
    aliases: ['place brush', 'placebrush', 'map canvas', 'map painting', 'firebase project', 'full stack project'],
    tags: ['map', 'leaflet', 'firebase', 'firestore', 'geolocation', 'gps', 'pwa', 'stripe', 'tailwind', 'realtime'],
    links: [liveDemo('place-brush'), PORTFOLIO_LINK],
  },
  {
    id: 'project-mavindao',
    category: 'project',
    title: 'MavinDAO — Creator SubDAO Platform',
    summary:
      "MavinDAO (2022) is a Miami Hack Week '22 Web3 application that lets creators launch fan-governed subDAOs on Polygon directly from the browser.",
    details: [
      'Browser-based contract deployment with React and web3.js, targeting the Polygon Mumbai testnet',
      'Moralis backend for wallet authentication, chain state queries, and subDAO metadata',
      'Built by a 4-person hackathon team and showcased on Devpost as a working prototype',
    ],
    context: [
      'Problem: independent creators and communities lacked an accessible way to spin up token-gated voting without hand-deploying contracts.',
      'Stack: JavaScript, React, Solidity, Web3.js, Polygon, Moralis.',
    ],
    aliases: ['mavindao', 'mavin dao', 'mavin', 'hackathon', 'miami hack week', 'hack week', 'subdao'],
    tags: ['dao', 'polygon', 'react', 'solidity', 'moralis', 'web3', 'governance', 'creators'],
    links: [{ label: 'MavinDAO repo', href: 'https://github.com/brandonbehbahani/MavinDAO' }],
  },
  {
    id: 'project-breadcrumb-miami',
    category: 'project',
    title: 'BreadCrumbMiami — GPS Proximity Messaging App',
    summary:
      'BreadCrumbMiami (2022) is a location-locked messaging app that restricts creating and reading notes to a 1-mile GPS radius around physical coordinates in Miami.',
    details: [
      'Visitors post only at their current latitude/longitude and read notes within a 1-mile radius',
      'Android client (Java + Google Maps / GPS APIs) paired with a React Router and Firebase web app',
      'Published as an open-source project',
    ],
    context: [
      'Problem: standard social feeds detach posts from physical neighborhoods, making hyper-local messages hard to tie to real-world presence.',
      'Stack: Java, Android, Google Maps API, React, Firebase.',
    ],
    aliases: ['breadcrumbmiami', 'breadcrumb miami', 'breadcrumb', 'bread crumb', 'android app', 'mobile app', 'android'],
    tags: ['java', 'gps', 'firebase', 'react', 'geofence', 'messaging', 'proximity', 'maps', 'mobile'],
    links: [{ label: 'BreadCrumbMiami repo', href: 'https://github.com/brandonbehbahani/BreadCrumbMiami' }],
  },
  // From portfolio pull request #4. Not in the overview above until that is merged, see TODO.md.
  {
    id: 'project-ideaforge',
    category: 'project',
    title: 'Idea Forge — Multi-Agent Idea Evolution Harness',
    summary:
      'Idea Forge (2026) is a Python harness that drafts ideas in parallel, judges and refines them over several generations, then expands the winner into an execution blueprint.',
    details: [
      'Agents draft candidates through different lenses, a judge scores them, and the strongest are refined or hybridized while a fresh-from-goal restart keeps the pool diverse',
      'Judging covers novelty, feasibility, interestingness, clarity, and goal alignment, and a separate audit labels numbers as grounded or unverified',
      'Provider-agnostic LLM layer with separate generation, judge, and refine roles: 8 providers plus custom endpoints',
      'FastAPI Studio web UI that streams each stage over Server-Sent Events, alongside a Rich command-line interface',
      'The live demo runs the Studio interface in the browser, with a sample replay that needs no API key',
    ],
    context: [
      'Problem: a single LLM prompt tends to return one plausible, generic idea with no comparison against alternatives, no check on its claims, and no path from pitch to plan.',
      'Stack: Python, FastAPI, Pydantic, Server-Sent Events, Multi-Provider LLMs, Rich CLI.',
    ],
    aliases: ['idea forge', 'ideaforge', 'idea evolution', 'multi-agent', 'ai project', 'ai agents', 'python project'],
    tags: ['ai', 'agents', 'llm', 'python', 'fastapi', 'pydantic', 'studio', 'cli', 'blueprint'],
    links: [liveDemo('ideaforge')],
  },
];

export const BRANDON_PORTFOLIO_KNOWLEDGE: KnowledgePack = {
  id: 'brandon-behbahani-portfolio',
  version: '2026.12',
  subject: { name: 'Brandon Behbahani', aliases: ['Brandon', 'Behbahani'] },
  description: "Verified facts about Brandon Behbahani's work, skills, projects, and contact details.",
  url: PORTFOLIO_URL,
  defaultEntryId: 'profile',
  contactEntryId: 'contact',
  entries: [...profileEntries, ...skillEntries, ...experienceEntries, ...projectEntries],
  suggestedQuestions: [
    { label: 'AWS & Cloud experience?', question: 'What AWS and cloud experience does Brandon have?' },
    { label: 'Tell me about Hearth', question: 'Tell me about Hearth' },
    { label: 'Show top projects', question: 'What projects has Brandon built?' },
    { label: 'Availability & contact', question: 'Is Brandon available for hire?' },
  ],
};

/** Small models copy Markdown syntax badly, so facts are given to them as plain text. */
function toPlainText(text: string): string {
  return text.replace(/\*\*/g, '').replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 $2');
}

function formatEntryForPrompt(entry: KnowledgeEntry): string {
  const facts = [...(entry.details ?? []), ...(entry.context ?? [])];
  return [`${entry.title}: ${entry.summary}`, ...facts.map((fact) => `- ${fact}`)]
    .map(toPlainText)
    .join('\n');
}

/** The facts of these entries as the model sees them, and as its answers are checked. */
export function formatFacts(entries: readonly KnowledgeEntry[]): string {
  return entries.map(formatEntryForPrompt).join('\n\n');
}

/**
 * Builds the grounded system prompt. It is short and ends with the facts on purpose:
 * models this small follow a few plain instructions, and copy best from text that is
 * close to the question. Only the given entries are included. Works with any pack.
 */
export function buildSystemPrompt(
  pack: KnowledgePack,
  relevantEntries: KnowledgeEntry[],
): string {
  const { name } = pack.subject;
  const entries = relevantEntries.length
    ? relevantEntries
    : pack.entries.filter((entry) => entry.id === pack.defaultEntryId);

  return [
    buildInstructions(name),
    '',
    'Information:',
    formatFacts(entries),
  ].join('\n');
}

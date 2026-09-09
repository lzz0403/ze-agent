/**
 * Deterministic first-pass planning for CTF and authorized pentest runs.
 *
 * This module deliberately does not execute tools. It turns confirmed scope
 * and observed evidence into a small, read-only/low-impact probe plan, routes
 * relevant bundled skills, records technique-family coverage, and provides
 * semantic-ish seed novelty and reframe suggestions. Keeping these decisions
 * pure makes them suitable for the intake, main-agent, and future work-ledger
 * paths without adding another LLM turn.
 */

import { categoryProtocol } from "./category-protocol.ts";
import type { ChallengeCategory } from "./challenge.ts";
import type { ConfirmedScope } from "./intake.ts";

export type EvidenceStatus = "observed" | "tested" | "confirmed" | "ruled-out";

export interface TriageEvidence {
	readonly text: string;
	/** Attempts and negative findings count as completed coverage unless status overrides them. */
	readonly kind?: "observation" | "attempt" | "negative-finding";
	/** Explicit statuses are authoritative; unstructured text uses conservative heuristics. */
	readonly status?: EvidenceStatus;
	/** Technique-family IDs explicitly addressed by this evidence. */
	readonly families?: readonly string[];
}

export type TriageEvidenceInput = string | TriageEvidence;

export type TechniqueCoverageStatus = "uncovered" | "indicated" | "covered";

export interface TechniqueCoverage {
	readonly family: string;
	readonly label: string;
	readonly status: TechniqueCoverageStatus;
	readonly evidence: readonly string[];
}

export interface SkillRoute {
	readonly name: string;
	readonly source: "category" | "evidence";
	readonly reason: string;
	readonly evidence?: string;
}

export interface FastTriageProbe {
	readonly id: string;
	readonly category: ChallengeCategory;
	readonly family: string;
	readonly title: string;
	/** Prompt-ready bounded operation; deliberately not a directly executed tool call. */
	readonly commandOrAction: string;
	readonly expectedSignal: string;
	readonly cost: "tiny" | "small";
	readonly safety: string;
	readonly target?: string;
}

export interface ReframeSuggestion {
	readonly family: string;
	readonly title: string;
	readonly prompt: string;
	readonly rationale: string;
}

export interface SeedText {
	readonly title: string;
	readonly prompt: string;
	readonly target?: string;
	readonly port?: string;
}

export interface SeedNovelty {
	readonly fingerprint: string;
	readonly score: number;
	readonly duplicate: boolean;
	readonly similarity: number;
	readonly closestSeed?: number;
	readonly families: readonly string[];
	readonly newlyCoveredFamilies: readonly string[];
}

export interface FastTriagePlan {
	readonly category: ChallengeCategory;
	readonly probes: readonly FastTriageProbe[];
	readonly skills: readonly SkillRoute[];
	readonly coverage: readonly TechniqueCoverage[];
	/** Families without tested/confirmed/ruled-out evidence; indicated families remain here. */
	readonly uncoveredFamilies: readonly string[];
	readonly reframes: readonly ReframeSuggestion[];
}

interface ProbeTemplate {
	readonly id: string;
	readonly title: string;
	readonly objective: string;
	readonly method: string;
	readonly impact: "passive" | "low-impact";
}

interface TechniqueFamilyDefinition {
	readonly id: string;
	readonly label: string;
	readonly priority: number;
	readonly signals: readonly RegExp[];
	/** Raw output matching one of these is sufficient evidence that the check happened. */
	readonly proofSignals?: readonly RegExp[];
	readonly probe?: ProbeTemplate;
	readonly reframe: string;
}

const COMPLETION_SIGNAL =
	/\b(?:tested|checked|enumerated|mapped|inspected|confirmed|verified|ruled[ -]?out|not vulnerable|negative|completed|attempted|probed|scanned|dumped|decoded|decompiled|traced)\b|已(?:测试|检查|枚举|确认|验证|排除|扫描|尝试)|未发现|结果为|完成/u;

const FAMILY_CATALOG: Record<ChallengeCategory, readonly TechniqueFamilyDefinition[]> = {
	web: [
		{
			id: "web.surface-map",
			label: "HTTP surface and routes",
			priority: 100,
			signals: [/\b(?:http|route|endpoint|robots\.txt|sitemap|javascript bundle|source map|api)\b/i],
			proofSignals: [/\bHTTP\/\d(?:\.\d)?\s+[1-5]\d\d\b/i, /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/\S*/],
			probe: {
				id: "web-baseline-response",
				title: "Capture the normal HTTP baseline",
				objective:
					"Identify status, headers, cookies, redirects, visible routes, and client assets from one normal flow.",
				method: "Inspect one bounded HEAD/GET exchange and the returned HTML or API document; do not fuzz.",
				impact: "low-impact",
			},
			reframe: "Treat the application as a route and trust-boundary graph, not as a single vulnerable parameter.",
		},
		{
			id: "web.auth-access",
			label: "Authentication and authorization",
			priority: 92,
			signals: [/\b(?:login|auth|authorization|session|cookie|jwt|jwe|oauth|oidc|saml|idor|admin)\b/i],
			probe: {
				id: "web-auth-boundary",
				title: "Map identity and authorization boundaries",
				objective:
					"Record anonymous and authenticated states, token/cookie formats, roles, and object ownership checks.",
				method: "Compare documented or already-observed flows without credential guessing or account mutation.",
				impact: "low-impact",
			},
			reframe: "Assume the bug is a trust-boundary or state-transition error rather than a password problem.",
		},
		{
			id: "web.injection",
			label: "Input and interpreter injection",
			priority: 84,
			signals: [
				/\b(?:sqli|sql injection|nosql|ssti|template injection|command injection|ldap injection|xpath|graphql)\b/i,
				/\b(?:syntax error|stack trace|template|query)\b/i,
			],
			probe: {
				id: "web-input-model",
				title: "Inventory interpreter-facing inputs",
				objective: "Locate parameters that reach queries, templates, shells, expression languages, or serializers.",
				method:
					"Use source, errors, and one normal request to build the input-to-interpreter map; no automated injection run.",
				impact: "passive",
			},
			reframe:
				"Change representation: inspect which parser or interpreter consumes the value before choosing payloads.",
		},
		{
			id: "web.server-side-fetch",
			label: "Server-side fetch and internal reachability",
			priority: 78,
			signals: [/\b(?:ssrf|webhook|callback|fetch|proxy|url preview|metadata service|internal service)\b/i],
			probe: {
				id: "web-fetch-boundary",
				title: "Locate server-side URL consumers",
				objective:
					"Identify features that fetch, render, import, proxy, or validate attacker-controlled locations.",
				method:
					"Inspect existing forms, API schemas, source, and error messages without sending internal-target payloads.",
				impact: "passive",
			},
			reframe: "Ask whether the server can cross a network boundary on the user's behalf.",
		},
		{
			id: "web.file-processing",
			label: "Files, paths, archives, and serialization",
			priority: 76,
			signals: [
				/\b(?:upload|download|file|path traversal|lfi|rfi|archive|zip|xml|xxe|deserialize|pickle|objectinputstream)\b/i,
			],
			probe: {
				id: "web-file-lifecycle",
				title: "Trace the file and object lifecycle",
				objective: "Map names, paths, parsers, storage, conversions, downloads, and deserialization boundaries.",
				method: "Inspect accepted metadata and normal samples; do not upload active payloads during triage.",
				impact: "passive",
			},
			reframe: "Follow the artifact across parsers and path normalizers instead of testing only its extension.",
		},
		{
			id: "web.client-side",
			label: "Browser and client-side execution",
			priority: 70,
			signals: [/\b(?:xss|dom|csp|postmessage|service worker|admin bot|browser|client-side|frontend)\b/i],
			probe: {
				id: "web-client-dataflow",
				title: "Map browser-controlled data flows",
				objective: "Identify sources, DOM sinks, privileged bot behavior, CSP, and cross-window messaging.",
				method: "Read returned markup and scripts; do not trigger a bot or exfiltration during triage.",
				impact: "passive",
			},
			reframe: "Model the browser or admin bot as a second principal with different trust and visibility.",
		},
		{
			id: "web.parser-state",
			label: "Parser discrepancies and state machines",
			priority: 68,
			signals: [
				/\b(?:request smuggling|parser|content-type|method override|cache|race condition|workflow|state machine|normalization)\b/i,
			],
			probe: {
				id: "web-parser-inventory",
				title: "Inventory parser and workflow boundaries",
				objective: "List proxies, content types, alternate methods, cache layers, and state-changing transitions.",
				method: "Derive the comparison matrix from normal traffic and source before sending differential requests.",
				impact: "passive",
			},
			reframe: "Look for two components that interpret the same request or state differently.",
		},
	],
	pwn: [
		{
			id: "pwn.binary-profile",
			label: "Architecture and mitigations",
			priority: 100,
			signals: [/\b(?:elf|pe32|mach-o|architecture|amd64|x86-64|aarch64|checksec|relro|canary|nx|pie)\b/i],
			proofSignals: [/\bELF\s+(?:32|64)-bit\b/i, /\b(?:RELRO|Canary|NX|PIE)\s*[:=]/i],
			probe: {
				id: "pwn-profile-binary",
				title: "Profile the binary and runtime",
				objective: "Record hashes, format, architecture, interpreter, linked libraries, and mitigations.",
				method: "Inspect metadata and security properties without executing the challenge binary.",
				impact: "passive",
			},
			reframe: "Rebuild the exploit plan from the actual architecture, mitigations, loader, and libc assumptions.",
		},
		{
			id: "pwn.protocol-behavior",
			label: "Input protocol and observable behavior",
			priority: 92,
			signals: [/\b(?:prompt|menu|stdin|socket|protocol|sample input|usage|argument)\b/i],
			probe: {
				id: "pwn-input-contract",
				title: "Document the input contract",
				objective:
					"Identify framing, menu states, length fields, encodings, and local/remote behavior differences.",
				method: "Use supplied samples, strings, and one bounded normal interaction; no fuzzing.",
				impact: "low-impact",
			},
			reframe: "Treat the target as a protocol state machine before treating it as a crash oracle.",
		},
		{
			id: "pwn.memory-control",
			label: "Memory corruption and control primitive",
			priority: 86,
			signals: [
				/\b(?:buffer overflow|stack overflow|heap|use-after-free|uaf|double free|format string|segfault|rip|eip)\b/i,
			],
			probe: {
				id: "pwn-primitive-hypothesis",
				title: "Classify the likely control primitive",
				objective: "Separate crash, offset control, instruction control, leak, and write capabilities.",
				method: "Use static call sites and existing crash evidence; do not launch an unbounded fuzzer.",
				impact: "passive",
			},
			reframe:
				"Stop aiming directly at code execution; identify the smallest proven read, write, or control primitive first.",
		},
		{
			id: "pwn.leak-layout",
			label: "Information disclosure and layout",
			priority: 78,
			signals: [/\b(?:leak|address|pointer|aslr|libc base|stack address|heap base|got|plt)\b/i],
			probe: {
				id: "pwn-layout-dependencies",
				title: "Map layout dependencies",
				objective: "List which bases, symbols, canaries, or heap state the candidate exploit still requires.",
				method:
					"Inspect imports, relocations, and current evidence; do not assume local offsets equal remote offsets.",
				impact: "passive",
			},
			reframe: "Ask which single disclosure would collapse the most address uncertainty.",
		},
		{
			id: "pwn.sandbox-runtime",
			label: "Sandbox, seccomp, and runtime constraints",
			priority: 70,
			signals: [/\b(?:seccomp|sandbox|syscall|chroot|namespace|docker|qemu|loader|ld-linux|glibc|musl)\b/i],
			probe: {
				id: "pwn-runtime-constraints",
				title: "Identify runtime constraints",
				objective: "Record available syscalls, filesystem view, loader/libc pairing, and execution restrictions.",
				method: "Inspect supplied runtime artifacts and static policy data before attempting a bypass.",
				impact: "passive",
			},
			reframe:
				"Design for the permitted runtime primitive instead of assuming a shell is the only success condition.",
		},
		{
			id: "pwn.reliability",
			label: "Exploit reliability and proof",
			priority: 60,
			signals: [/\b(?:exploit script|pwntools|retry|timeout|remote proof|reliable|race)\b/i],
			reframe:
				"Turn the current primitive into a deterministic script with explicit synchronization and bounded retries.",
		},
	],
	re: [
		{
			id: "re.artifact-profile",
			label: "Format, architecture, and packaging",
			priority: 100,
			signals: [/\b(?:elf|pe32|mach-o|dex|class file|wasm|bytecode|firmware|packed|upx|architecture)\b/i],
			proofSignals: [/\bELF\s+(?:32|64)-bit\b/i, /\bPE32\+?\b/i, /\bWebAssembly\b/i],
			probe: {
				id: "re-profile-artifact",
				title: "Profile the artifact",
				objective: "Record hash, format, architecture, sections, imports, entry point, and packing indicators.",
				method: "Use metadata and static inspection; do not execute an untrusted artifact during triage.",
				impact: "passive",
			},
			reframe:
				"Choose analysis tooling from the actual file format and runtime rather than the filename or challenge label.",
		},
		{
			id: "re.static-structure",
			label: "Static structure and data references",
			priority: 92,
			signals: [
				/\b(?:disassembly|decompiler|ghidra|ida|radare|function|cross-reference|xref|import|string table)\b/i,
			],
			probe: {
				id: "re-static-landmarks",
				title: "Find static landmarks",
				objective:
					"Locate entry points, input handling, comparisons, crypto imports, success strings, and data tables.",
				method: "Inspect strings, imports, symbols, and cross-references before broad decompilation.",
				impact: "passive",
			},
			reframe: "Work backward from success and comparison sites instead of reading every function forward.",
		},
		{
			id: "re.dynamic-behavior",
			label: "Dynamic behavior and tracing",
			priority: 84,
			signals: [/\b(?:debugger|gdb|lldb|trace|strace|ltrace|breakpoint|runtime|observable behavior)\b/i],
			probe: {
				id: "re-runtime-contract",
				title: "Define a bounded runtime observation",
				objective: "Determine inputs, outputs, file/network effects, and one useful breakpoint or trace boundary.",
				method: "Plan an isolated normal execution with explicit timeout; do not run it in triage itself.",
				impact: "passive",
			},
			reframe:
				"Replace a hard static question with the smallest runtime observation that distinguishes competing hypotheses.",
		},
		{
			id: "re.transform-recovery",
			label: "Input transformations and validation",
			priority: 80,
			signals: [/\b(?:xor|rotate|lookup table|s-box|checksum|comparison|validate|transform|key schedule)\b/i],
			probe: {
				id: "re-validation-slice",
				title: "Slice the validation path",
				objective: "Identify input acquisition, transformation stages, constants, and final comparison semantics.",
				method: "Build a compact data-flow sketch from static evidence before writing a solver.",
				impact: "passive",
			},
			reframe: "Express the validation routine as reversible transformations or constraints rather than prose.",
		},
		{
			id: "re.anti-analysis",
			label: "Packing, obfuscation, and anti-analysis",
			priority: 72,
			signals: [
				/\b(?:obfuscat|control flow flatten|opaque predicate|anti-debug|self-modifying|virtual machine|vmprotect|packed|upx)\b/i,
			],
			probe: {
				id: "re-obfuscation-boundary",
				title: "Classify the anti-analysis boundary",
				objective: "Separate packer, anti-debug checks, control-flow obfuscation, and custom-VM behavior.",
				method:
					"Inspect entry stubs, entropy, sections, and control-flow shape without attempting wholesale deobfuscation.",
				impact: "passive",
			},
			reframe:
				"Avoid deobfuscating everything; isolate the input-to-comparison slice or emulate only the relevant region.",
		},
		{
			id: "re.emulation",
			label: "Emulation and symbolic execution",
			priority: 62,
			signals: [/\b(?:unicorn|angr|emulat|symbolic execution|constraint solver)\b/i],
			reframe: "Emulate the smallest stable region and cross-check its outputs against one native trace.",
		},
	],
	crypto: [
		{
			id: "crypto.primitive-model",
			label: "Primitive and attacker model",
			priority: 100,
			signals: [/\b(?:rsa|aes|des|chacha|ecc|ecdsa|dsa|diffie|hash|hmac|cipher|signature|oracle|primitive)\b/i],
			proofSignals: [/\b(?:RSA|AES|DES|ChaCha20|ECDSA|SHA-?(?:1|2|256|512)|MD5)\b/],
			probe: {
				id: "crypto-model",
				title: "State the cryptographic model",
				objective:
					"Record primitive, parameters, message format, known values, unknowns, and attacker capabilities.",
				method: "Read the challenge source and samples; do not start a broad solver search.",
				impact: "passive",
			},
			reframe: "Restate the problem as known values, unknown values, equations, and available oracle queries.",
		},
		{
			id: "crypto.encoding-format",
			label: "Encoding and message format",
			priority: 92,
			signals: [/\b(?:base64|hex|pem|der|asn\.1|padding|pkcs|endianness|encoding|serialize)\b/i],
			probe: {
				id: "crypto-format",
				title: "Normalize encodings and field boundaries",
				objective: "Identify alphabets, byte order, padding, serialization, and repeated structural fields.",
				method: "Decode only reversible representations and preserve the original bytes.",
				impact: "passive",
			},
			reframe: "Separate representation mistakes from weaknesses in the underlying primitive.",
		},
		{
			id: "crypto.entropy-reuse",
			label: "Entropy, nonce, and key reuse",
			priority: 88,
			signals: [/\b(?:nonce|iv|random|rng|seed|entropy|reuse|repeated key|same key|timestamp)\b/i],
			probe: {
				id: "crypto-reuse",
				title: "Check samples for reuse and weak entropy",
				objective: "Compare nonces, IVs, keys, prefixes, timestamps, and repeated blocks across supplied samples.",
				method: "Run deterministic local comparisons only; do not brute-force a keyspace.",
				impact: "passive",
			},
			reframe: "Ask what randomness should be unique and whether the samples prove that it is not.",
		},
		{
			id: "crypto.oracle",
			label: "Oracle and side-channel behavior",
			priority: 80,
			signals: [
				/\b(?:oracle|padding error|timing|chosen plaintext|chosen ciphertext|error difference|side channel)\b/i,
			],
			probe: {
				id: "crypto-oracle-contract",
				title: "Define the oracle contract",
				objective: "Record controllable inputs, observable output classes, rate limits, and query budget.",
				method: "Use documentation and existing samples before issuing any adaptive query sequence.",
				impact: "passive",
			},
			reframe: "Measure the information returned by one query before selecting an oracle attack.",
		},
		{
			id: "crypto.algebraic-structure",
			label: "Algebraic and parameter weakness",
			priority: 76,
			signals: [
				/\b(?:modulus|prime|factor|gcd|lattice|lll|small exponent|discrete log|curve|polynomial|congruence)\b/i,
			],
			probe: {
				id: "crypto-invariants",
				title: "Extract algebraic invariants",
				objective: "List equations, modulus relationships, bounds, shared factors, and independence assumptions.",
				method: "Validate small deterministic identities before launching expensive mathematics.",
				impact: "passive",
			},
			reframe: "Test the cheapest invariant—such as GCD, bounds, or reuse—before choosing a specialized attack.",
		},
		{
			id: "crypto.implementation",
			label: "Implementation and protocol mistakes",
			priority: 70,
			signals: [
				/\b(?:implementation|custom crypto|homebrew|compare|length extension|type confusion|sign|verify|decrypt)\b/i,
			],
			reframe: "Audit how the primitive is composed and validated, not only the primitive's textbook security.",
		},
	],
	misc: [
		{
			id: "misc.artifact-identification",
			label: "Artifact identification and preservation",
			priority: 100,
			signals: [
				/\b(?:mime|file type|magic bytes|hash|sha256|archive|image|audio|video|pdf|pcap|memory dump|filesystem)\b/i,
			],
			proofSignals: [
				/\b(?:PNG image data|JPEG image data|PDF document|pcap capture file|Zip archive data|SHA-?256)\b/i,
			],
			probe: {
				id: "misc-profile-artifact",
				title: "Identify and preserve the artifact",
				objective:
					"Record hash, real file type, size, container structure, and an immutable working copy strategy.",
				method: "Inspect metadata and magic bytes without modifying or extracting over the source artifact.",
				impact: "passive",
			},
			reframe: "Ignore the extension and classify the artifact from signatures, structure, and provenance.",
		},
		{
			id: "misc.metadata",
			label: "Metadata and contextual clues",
			priority: 90,
			signals: [/\b(?:exif|metadata|timestamp|author|comment|gps|filename|header field)\b/i],
			probe: {
				id: "misc-metadata",
				title: "Inventory metadata",
				objective: "Capture timestamps, comments, authorship, dimensions, encodings, and format-specific headers.",
				method: "Use read-only metadata inspection and retain exact values as evidence.",
				impact: "passive",
			},
			reframe: "Treat metadata as part of the challenge data rather than disposable decoration.",
		},
		{
			id: "misc.embedded-content",
			label: "Embedded and appended content",
			priority: 84,
			signals: [/\b(?:embedded|appended|trailing data|binwalk|carve|polyglot|archive member|resource fork)\b/i],
			probe: {
				id: "misc-container-map",
				title: "Map embedded content",
				objective: "Identify nested containers, appended bytes, alternate streams, and conflicting signatures.",
				method: "List structure and offsets first; extract only to a separate workspace later.",
				impact: "passive",
			},
			reframe: "Model the file as a container or polyglot instead of assuming one parser sees all of it.",
		},
		{
			id: "misc.steganography",
			label: "Steganography and hidden channels",
			priority: 74,
			signals: [/\b(?:steg|lsb|bit plane|palette|spectrogram|watermark|hidden channel|zero width)\b/i],
			probe: {
				id: "misc-hidden-channel",
				title: "Check format-appropriate hidden channels",
				objective:
					"Select likely channels from format properties, dimensions, palettes, samples, or textual controls.",
				method: "Inspect bounded statistical summaries before trying extraction catalogs or passwords.",
				impact: "passive",
			},
			reframe: "Choose hidden-channel tests from the artifact's structure, not from a generic stego checklist.",
		},
		{
			id: "misc.network-forensics",
			label: "Network and log forensics",
			priority: 76,
			signals: [/\b(?:pcap|packet|tcp stream|dns|http stream|log|event|timeline|flow)\b/i],
			probe: {
				id: "misc-traffic-summary",
				title: "Summarize conversations and protocols",
				objective:
					"Identify endpoints, protocols, stream counts, anomalies, transferred objects, and a rough timeline.",
				method: "Read capture or log indexes first; do not replay traffic.",
				impact: "passive",
			},
			reframe: "Move from individual packets to conversations, identities, and timeline transitions.",
		},
		{
			id: "misc.transform-recovery",
			label: "Reversible transformations and recovery",
			priority: 68,
			signals: [/\b(?:base64|hex|xor|rotate|compression|corrupt|repair|recover|decode|encoding)\b/i],
			reframe:
				"Write down each reversible transformation and verify every intermediate artifact before adding another.",
		},
	],
	pentest: [
		{
			id: "pentest.asset-discovery",
			label: "Assets, aliases, and reachable networks",
			priority: 100,
			signals: [/\b(?:cidr|subnet|host discovery|hostname|domain|dns|ip address|reachable|asset)\b/i],
			probe: {
				id: "pentest-scope-assets",
				title: "Normalize in-scope assets",
				objective:
					"Build canonical host identities with IP, hostname, URL, network, and known alias relationships.",
				method: "Use only confirmed scope and already-observed identifiers; do not expand beyond authorization.",
				impact: "passive",
			},
			reframe:
				"Reason over canonical assets and aliases instead of treating every address spelling as a new target.",
		},
		{
			id: "pentest.service-enumeration",
			label: "Service inventory and fingerprinting",
			priority: 96,
			signals: [/\b(?:nmap|port|tcp|udp|service|banner|version|ssh|smb|rdp|winrm|mysql|postgres)\b/i],
			proofSignals: [/\b\d{1,5}\/(?:tcp|udp)\s+open\b/i, /\bPORT\s+STATE\s+SERVICE\b/i],
			probe: {
				id: "pentest-service-baseline",
				title: "Create a bounded service inventory",
				objective:
					"Record known open doors, protocols, versions, TLS names, and confidence without repeating completed scans.",
				method: "Consult the work ledger first; plan only missing low-rate fingerprints inside confirmed scope.",
				impact: "low-impact",
			},
			reframe: "Prioritize one discriminating service fingerprint over another broad scan.",
		},
		{
			id: "pentest.web-surface",
			label: "Web applications and virtual hosts",
			priority: 88,
			signals: [/\b(?:http|https|website|web app|virtual host|vhost|api|login page|server header)\b/i],
			probe: {
				id: "pentest-web-baseline",
				title: "Baseline each distinct web application",
				objective:
					"Record scheme, host identity, redirect chain, title, headers, authentication boundary, and visible routes.",
				method: "Use one normal request per distinct service identity; no directory brute force.",
				impact: "low-impact",
			},
			reframe: "Separate virtual hosts and applications before treating every HTTP port as the same surface.",
		},
		{
			id: "pentest.initial-access",
			label: "Initial access and exploitability",
			priority: 82,
			signals: [/\b(?:vulnerability|cve-|exploit|rce|webshell|initial access|foothold|authentication bypass)\b/i],
			reframe:
				"Choose the lowest-cost finding that creates a durable access primitive, not the loudest vulnerability class.",
		},
		{
			id: "pentest.access-session",
			label: "Durable access and session health",
			priority: 80,
			signals: [/\b(?:shell|ssh session|webshell|session id|foothold|re-entry|reentry|meterpreter|beacon)\b/i],
			probe: {
				id: "pentest-access-state",
				title: "Verify existing access state",
				objective:
					"Identify current sessions, principals, endpoints, liveness, and safe re-entry methods before re-exploitation.",
				method:
					"Consult registered access/session records; plan one harmless identity check only when liveness is unknown.",
				impact: "low-impact",
			},
			reframe: "Reuse and stabilize a proven session before attempting the external exploit again.",
		},
		{
			id: "pentest.local-enumeration",
			label: "Host identity and local enumeration",
			priority: 76,
			signals: [/\b(?:whoami|hostname|id output|operating system|kernel|local enum|process|environment)\b/i],
			probe: {
				id: "pentest-host-context",
				title: "Establish foothold context",
				objective: "Record identity, groups, host, OS, network interfaces, processes, and execution constraints.",
				method: "Plan read-only identity and environment checks through the registered session.",
				impact: "low-impact",
			},
			reframe: "Treat a shell as the start of a host campaign, not as completion of the original service exploit.",
		},
		{
			id: "pentest.privilege-escalation",
			label: "Privilege escalation",
			priority: 74,
			signals: [
				/\b(?:sudo|suid|sgid|capabilities|cron|root|administrator|system privilege|privesc|privilege escalation)\b/i,
			],
			probe: {
				id: "pentest-privesc-baseline",
				title: "Map local privilege boundaries",
				objective:
					"Record effective privileges, delegated commands, special files, services, scheduled work, and writable trust paths.",
				method:
					"Use read-only enumeration through existing access; do not alter persistence or privileges during triage.",
				impact: "low-impact",
			},
			reframe:
				"Look for a trusted execution boundary the current principal can influence rather than trying generic exploits first.",
		},
		{
			id: "pentest.credentials",
			label: "Credential discovery and validation",
			priority: 72,
			signals: [/\b(?:credential|password|hash|token|private key|secret|api key|connection string)\b/i],
			probe: {
				id: "pentest-credential-map",
				title: "Map known credentials to principals and services",
				objective:
					"Record secret references, principals, source evidence, validation state, and untested target/service pairs.",
				method: "Use vault references and prior validation results; do not guess or spray credentials.",
				impact: "passive",
			},
			reframe:
				"Test evidence-backed credential reuse as a matrix of principal, secret, service, and reachability—not as brute force.",
		},
		{
			id: "pentest.route-pivot",
			label: "Routes, pivots, and internal reachability",
			priority: 70,
			signals: [/\b(?:route|pivot|socks|proxychains|tunnel|port forward|internal subnet|dual-homed|vpn)\b/i],
			probe: {
				id: "pentest-route-map",
				title: "Map reachability through owned hosts",
				objective:
					"Record source session, reachable networks, tunnel health, name resolution, and which tools can use the route.",
				method: "Inspect registered routes and host interfaces first; do not open a new tunnel during triage.",
				impact: "passive",
			},
			reframe:
				"Ask what the owned host can reach that the operator cannot, then route the next probe through that session.",
		},
		{
			id: "pentest.lateral-movement",
			label: "Lateral movement and trust relationships",
			priority: 66,
			signals: [
				/\b(?:lateral|remote execution|pass the hash|kerberos|winrm|psexec|trust relationship|credential reuse)\b/i,
			],
			reframe:
				"Derive lateral candidates from proven credentials, routes, and service compatibility instead of rescanning every host.",
		},
	],
};

interface NormalizedEvidence {
	readonly text: string;
	readonly status: EvidenceStatus;
	readonly families: readonly string[];
	readonly explicitStatus: boolean;
}

function normalizeEvidence(evidence: readonly TriageEvidenceInput[]): readonly NormalizedEvidence[] {
	const normalized: NormalizedEvidence[] = [];
	for (const entry of evidence) {
		if (typeof entry === "string") {
			const text = entry.trim();
			if (text !== "") normalized.push({ text, status: "observed", families: [], explicitStatus: false });
			continue;
		}
		const text = entry.text.trim();
		if (text === "") continue;
		normalized.push({
			text,
			status:
				entry.status ??
				(entry.kind === "attempt" ? "tested" : entry.kind === "negative-finding" ? "ruled-out" : "observed"),
			families: [...new Set(entry.families ?? [])],
			explicitStatus: entry.status !== undefined || entry.kind === "attempt" || entry.kind === "negative-finding",
		});
	}
	return normalized;
}

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
	return patterns.some((pattern) => pattern.test(text));
}

function evidenceAddressesFamily(evidence: NormalizedEvidence, family: TechniqueFamilyDefinition): boolean {
	return evidence.families.includes(family.id) || matchesAny(evidence.text, family.signals);
}

function evidenceCoversFamily(evidence: NormalizedEvidence, family: TechniqueFamilyDefinition): boolean {
	if (evidence.families.includes(family.id)) {
		return evidence.status === "tested" || evidence.status === "confirmed" || evidence.status === "ruled-out";
	}
	if (evidence.explicitStatus) {
		return evidence.status !== "observed" && matchesAny(evidence.text, family.signals);
	}
	return COMPLETION_SIGNAL.test(evidence.text) || matchesAny(evidence.text, family.proofSignals ?? []);
}

/** Build a stable, priority-ordered technique-family coverage matrix. */
export function buildTechniqueCoverage(
	category: ChallengeCategory,
	evidence: readonly TriageEvidenceInput[],
): readonly TechniqueCoverage[] {
	const normalized = normalizeEvidence(evidence);
	return FAMILY_CATALOG[category].map((family) => {
		const relevant = normalized.filter((entry) => evidenceAddressesFamily(entry, family));
		const covered = relevant.some((entry) => evidenceCoversFamily(entry, family));
		return {
			family: family.id,
			label: family.label,
			status: covered ? "covered" : relevant.length > 0 ? "indicated" : "uncovered",
			evidence: relevant.map((entry) => entry.text),
		};
	});
}

/** Return every family that still lacks tested, confirmed, or ruled-out evidence. */
export function uncoveredTechniqueFamilies(coverage: readonly TechniqueCoverage[]): readonly string[] {
	return coverage.filter((entry) => entry.status !== "covered").map((entry) => entry.family);
}

interface SkillSignal {
	readonly name: string;
	readonly patterns: readonly RegExp[];
	readonly reason: string;
}

const SKILL_SIGNALS: readonly SkillSignal[] = [
	{
		name: "ctf-web",
		patterns: [
			/\b(?:jwt|jwe|oauth|oidc|saml|sqli|sql injection|ssti|ssrf|xxe|xss|prototype pollution|request smuggling|web3)\b/i,
		],
		reason: "web-specific exploit feature observed",
	},
	{
		name: "web-enumeration",
		patterns: [/\b(?:http|https|route|endpoint|virtual host|vhost|javascript bundle|api|robots\.txt)\b/i],
		reason: "HTTP surface or application routing observed",
	},
	{
		name: "web-exploitation",
		patterns: [/\b(?:vulnerability|bypass|injection|rce|file read|idor|ssrf|xss|xxe|ssti|jwt)\b/i],
		reason: "candidate web exploitation primitive observed",
	},
	{
		name: "binary-exploitation",
		patterns: [
			/\b(?:elf|checksec|relro|canary|nx|pie|buffer overflow|format string|heap|uaf|segfault|rop|ret2libc)\b/i,
		],
		reason: "native binary or memory-corruption feature observed",
	},
	{
		name: "reverse-engineering",
		patterns: [/\b(?:disassembly|decompiler|ghidra|ida|radare|bytecode|pe32|mach-o|wasm|packed|obfuscat)\b/i],
		reason: "reverse-engineering artifact or technique observed",
	},
	{
		name: "re-unicorn-emulation",
		patterns: [
			/\b(?:control flow flatten|opaque predicate|unicorn|static analysis.*(?:failed|stuck)|angr.*(?:failed|stuck))\b/i,
		],
		reason: "heavy obfuscation or emulation need observed",
	},
	{
		name: "cryptanalysis",
		patterns: [
			/\b(?:rsa|aes|des|chacha|ecc|ecdsa|dsa|cipher|nonce|iv reuse|oracle|lattice|modulus|custom crypto)\b/i,
		],
		reason: "cryptographic primitive or weakness observed",
	},
	{
		name: "forensics",
		patterns: [
			/\b(?:pcap|packet capture|memory dump|filesystem image|steganography|exif|binwalk|polyglot|archive|pdf|png|jpeg)\b/i,
		],
		reason: "forensic artifact or hidden-content feature observed",
	},
	{
		name: "network-enumeration",
		patterns: [/\b(?:cidr|subnet|nmap|open port|service banner|host discovery|dns enumeration)\b/i],
		reason: "network or service enumeration feature observed",
	},
	{
		name: "privilege-escalation",
		patterns: [/\b(?:sudo|suid|sgid|linux capabilities|cron|privesc|privilege escalation|root shell)\b/i],
		reason: "local privilege boundary observed",
	},
	{
		name: "lateral-movement",
		patterns: [
			/\b(?:pivot|socks|proxychains|tunnel|port forward|internal subnet|lateral|pass the hash|winrm|psexec)\b/i,
		],
		reason: "route, pivot, or lateral-movement feature observed",
	},
	{
		name: "bruteforce-discipline",
		patterns: [/\b(?:brute force|hydra|medusa|ncrack|patator|password spray|wordlist|lockout|rate limit)\b/i],
		reason: "credential guessing or lockout risk observed",
	},
	{
		name: "ban-evasion",
		patterns: [/\b(?:host blocked|error 1129|fail2ban|source ip blocked|waf ban|connection-level ban)\b/i],
		reason: "connection-level source ban observed",
	},
];

/** Route category defaults and evidence-specific features to bundled skill names. */
export function routeSkills(
	scope: ConfirmedScope,
	evidence: readonly TriageEvidenceInput[],
	options: { readonly maxSkills?: number } = {},
): readonly SkillRoute[] {
	const maxSkills = boundedLimit(options.maxSkills, 8, 1, 16);
	const routes = new Map<string, SkillRoute>();
	for (const name of categoryProtocol(scope).recommendedSkills) {
		routes.set(name, {
			name,
			source: "category",
			reason: `${scope.category} category baseline`,
		});
	}
	const normalized = normalizeEvidence(evidence);
	for (const signal of SKILL_SIGNALS) {
		const match = normalized.find((entry) => matchesAny(entry.text, signal.patterns));
		if (match === undefined || routes.has(signal.name)) continue;
		routes.set(signal.name, {
			name: signal.name,
			source: "evidence",
			reason: signal.reason,
			evidence: match.text,
		});
	}
	return [...routes.values()].slice(0, maxSkills);
}

/** Stable skill-name-only form for automatic preload and prompt assembly. */
export function routeSkillNames(
	scope: ConfirmedScope,
	evidence: readonly TriageEvidenceInput[],
	options: { readonly maxSkills?: number } = {},
): readonly string[] {
	return routeSkills(scope, evidence, options).map((route) => route.name);
}

const PHRASE_CANONICALIZATIONS: readonly (readonly [RegExp, string])[] = [
	[/\b(?:structured query language injection|sql injection|sqli)\b/gi, " sqli "],
	[/\b(?:server side template injection|server-side template injection|ssti)\b/gi, " ssti "],
	[/\b(?:server side request forgery|server-side request forgery|ssrf)\b/gi, " ssrf "],
	[/\b(?:xml external entity|xxe)\b/gi, " xxe "],
	[/\b(?:cross site scripting|cross-site scripting|xss)\b/gi, " xss "],
	[/\b(?:remote code execution|command execution|rce)\b/gi, " rce "],
	[/\b(?:authentication bypass|authorization bypass|auth bypass|login bypass)\b/gi, " auth_bypass "],
	[/\b(?:directory traversal|path traversal)\b/gi, " path_traversal "],
	[/\b(?:local file inclusion|lfi)\b/gi, " lfi "],
	[/\b(?:json web token|jwt)\b/gi, " jwt "],
	[/\b(?:buffer overflow|stack overflow|buffer overrun|bof)\b/gi, " buffer_overflow "],
	[/\b(?:return oriented programming|return-oriented programming|rop)\b/gi, " rop "],
	[/\b(?:privilege escalation|priv esc|privesc)\b/gi, " privesc "],
	[/\b(?:lateral movement|network pivot|pivoting)\b/gi, " pivot "],
	[/\b(?:enumerate|enumerating|enumeration|map|mapping|discover|discovery|reconnaissance|recon)\b/gi, " enumerate "],
	[/SQL注入|数据库注入/gu, " sqli "],
	[/身份(?:认证|验证)?绕过|登录绕过/gu, " auth_bypass "],
	[/目录穿越|路径穿越/gu, " path_traversal "],
	[/缓冲区溢出|栈溢出/gu, " buffer_overflow "],
	[/权限提升|提权/gu, " privesc "],
	[/横向移动|网络转发|内网穿透/gu, " pivot "],
];

const FINGERPRINT_STOP_WORDS = new Set([
	"a",
	"an",
	"and",
	"at",
	"before",
	"by",
	"check",
	"determine",
	"explore",
	"first",
	"for",
	"from",
	"investigate",
	"into",
	"look",
	"of",
	"on",
	"possible",
	"potential",
	"probe",
	"test",
	"testing",
	"the",
	"then",
	"through",
	"to",
	"try",
	"use",
	"using",
	"validate",
	"verify",
	"via",
	"with",
	"分析",
	"检查",
	"探测",
	"测试",
	"尝试",
	"验证",
]);

function seedText(seed: SeedText | string): string {
	if (typeof seed === "string") return seed;
	const target = seed.target?.trim();
	const port = seed.port?.trim();
	const surface = target === undefined || target === "" ? "" : ` target ${target}${port ? ` port ${port}` : ""}`;
	return `${seed.title} ${seed.prompt}${surface}`;
}

function canonicalTokens(seed: SeedText | string): readonly string[] {
	let text = seedText(seed).normalize("NFKC").toLowerCase();
	for (const [pattern, replacement] of PHRASE_CANONICALIZATIONS) text = text.replace(pattern, replacement);
	text = text
		.replace(/https?:\/\//g, "")
		.replace(/\bwww\./g, "")
		.replace(/\p{P}+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	const tokens = text
		.split(" ")
		.map((token) => token.trim())
		.filter((token) => token !== "" && !FINGERPRINT_STOP_WORDS.has(token));
	return [...new Set(tokens)].sort();
}

/**
 * A semantic-ish fingerprint: normalize common technique synonyms, remove
 * planning boilerplate, and compare an order-independent set of meaningful
 * tokens. It is intentionally deterministic and dependency-free.
 */
export function canonicalSeedFingerprint(seed: SeedText | string): string {
	return canonicalTokens(seed).join(" ");
}

function tokenSimilarity(left: readonly string[], right: readonly string[]): number {
	if (left.length === 0 && right.length === 0) return 1;
	if (left.length === 0 || right.length === 0) return 0;
	const leftSet = new Set(left);
	const rightSet = new Set(right);
	let intersection = 0;
	for (const token of leftSet) if (rightSet.has(token)) intersection += 1;
	const union = leftSet.size + rightSet.size - intersection;
	const jaccard = intersection / union;
	const containment = intersection / Math.min(leftSet.size, rightSet.size);
	return jaccard * 0.65 + containment * 0.35;
}

function inferredFamilies(category: ChallengeCategory, seed: SeedText | string): readonly string[] {
	const text = seedText(seed);
	return FAMILY_CATALOG[category]
		.filter((family) => matchesAny(text, family.signals) || canonicalTokens(seed).includes(family.id.split(".")[1]))
		.map((family) => family.id);
}

/** Score one proposed seed against existing seeds and current family coverage (0–100). */
export function scoreSeedNovelty(
	candidate: SeedText | string,
	existing: readonly (SeedText | string)[],
	options: {
		readonly category: ChallengeCategory;
		readonly coverage?: readonly TechniqueCoverage[];
	},
): SeedNovelty {
	const tokens = canonicalTokens(candidate);
	const fingerprint = tokens.join(" ");
	let similarity = 0;
	let closestSeed: number | undefined;
	for (let index = 0; index < existing.length; index++) {
		const current = tokenSimilarity(tokens, canonicalTokens(existing[index]));
		if (current > similarity) {
			similarity = current;
			closestSeed = index;
		}
	}
	const duplicate = existing.some((seed) => canonicalSeedFingerprint(seed) === fingerprint) || similarity >= 0.86;
	const families = inferredFamilies(options.category, candidate);
	const uncovered = new Set(uncoveredTechniqueFamilies(options.coverage ?? []));
	const newlyCoveredFamilies = families.filter((family) => uncovered.has(family));
	const coverageBonus = newlyCoveredFamilies.length === 0 ? 0 : Math.min(20, 10 + newlyCoveredFamilies.length * 5);
	const score = duplicate ? 0 : Math.max(0, Math.min(100, Math.round((1 - similarity) * 80 + coverageBonus)));
	return {
		fingerprint,
		score,
		duplicate,
		similarity: Number(similarity.toFixed(4)),
		...(closestSeed !== undefined ? { closestSeed } : {}),
		families,
		newlyCoveredFamilies,
	};
}

/** Suggest novel ancestor-level reframes for the highest-priority uncovered families. */
export function suggestReframes(
	category: ChallengeCategory,
	coverage: readonly TechniqueCoverage[],
	existingSeeds: readonly (SeedText | string)[] = [],
	maxSuggestions = 3,
): readonly ReframeSuggestion[] {
	const limit = boundedLimit(maxSuggestions, 3, 0, 8);
	if (limit === 0) return [];
	const byFamily = new Map(coverage.map((entry) => [entry.family, entry]));
	const suggestions: ReframeSuggestion[] = [];
	for (const definition of FAMILY_CATALOG[category]) {
		const state = byFamily.get(definition.id);
		if (state?.status === "covered") continue;
		const suggestion: ReframeSuggestion = {
			family: definition.id,
			title: `Reframe around ${definition.label}`,
			prompt: definition.reframe,
			rationale:
				state?.status === "indicated"
					? `Evidence indicates ${definition.label}, but no tested or ruled-out result covers it.`
					: `${definition.label} remains outside the evidenced technique coverage.`,
		};
		if (scoreSeedNovelty(suggestion, [...existingSeeds, ...suggestions], { category, coverage }).duplicate) continue;
		suggestions.push(suggestion);
		if (suggestions.length >= limit) break;
	}
	return suggestions;
}

function boundedLimit(value: number | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * Produce the complete bounded deterministic plan. Probes are descriptions,
 * never executable commands; callers decide when and how authorized tools run.
 */
export function buildFastTriagePlan(
	scope: ConfirmedScope,
	evidence: readonly TriageEvidenceInput[] = [],
	options: {
		readonly maxProbes?: number;
		readonly maxSkills?: number;
		readonly maxReframes?: number;
		readonly existingSeeds?: readonly (SeedText | string)[];
	} = {},
): FastTriagePlan {
	const maxProbes = boundedLimit(options.maxProbes, 5, 1, 8);
	const coverage = buildTechniqueCoverage(scope.category, evidence);
	const coverageByFamily = new Map(coverage.map((entry) => [entry.family, entry]));
	const probes = FAMILY_CATALOG[scope.category]
		.filter((family) => family.probe !== undefined && coverageByFamily.get(family.id)?.status !== "covered")
		.sort((left, right) => {
			const leftIndicated = coverageByFamily.get(left.id)?.status === "indicated" ? 1 : 0;
			const rightIndicated = coverageByFamily.get(right.id)?.status === "indicated" ? 1 : 0;
			return rightIndicated - leftIndicated || right.priority - left.priority;
		})
		.slice(0, maxProbes)
		.map((family): FastTriageProbe => {
			const probe = family.probe!;
			return {
				id: probe.id,
				category: scope.category,
				family: family.id,
				title: probe.title,
				commandOrAction: probe.method,
				expectedSignal: probe.objective,
				cost: probe.impact === "passive" ? "tiny" : "small",
				safety:
					probe.impact === "passive"
						? "Read-only planning or artifact inspection; no target mutation."
						: "One bounded authorized baseline interaction; no target mutation, fuzzing, brute force, or exploitation.",
				...(scope.target !== undefined ? { target: scope.target } : {}),
			};
		});
	return {
		category: scope.category,
		probes,
		skills: routeSkills(scope, evidence, { maxSkills: options.maxSkills }),
		coverage,
		uncoveredFamilies: uncoveredTechniqueFamilies(coverage),
		reframes: suggestReframes(
			scope.category,
			coverage,
			options.existingSeeds,
			boundedLimit(options.maxReframes, 3, 0, 8),
		),
	};
}

/** Render the deterministic result as compact prompt context without JSON noise. */
export function renderFastTriagePlan(plan: FastTriagePlan): string {
	const lines = [`## Deterministic fast triage (${plan.category})`];
	for (const probe of plan.probes) {
		lines.push(
			`- ${probe.id} [${probe.family}; cost=${probe.cost}]: ${probe.commandOrAction} ` +
				`Expected signal: ${probe.expectedSignal} Safety: ${probe.safety}`,
		);
	}
	lines.push(`Auto-route skills: ${plan.skills.map((route) => route.name).join(", ") || "none"}`);
	lines.push(`Uncovered technique families: ${plan.uncoveredFamilies.join(", ") || "none"}`);
	if (plan.reframes.length > 0) {
		lines.push("Reframe candidates:");
		for (const reframe of plan.reframes) lines.push(`- ${reframe.family}: ${reframe.prompt}`);
	}
	return lines.join("\n");
}

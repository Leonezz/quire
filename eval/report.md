# Rendering evaluation — 2026-12-06

67/67 pass (100%), gate 85%. Reviewed goldens: 64.

| doc | framework | generator | extractor | words | golden | flags | diff |
|---|---|---|---|---:|---|---|---|
| ✅ acoup-gondor1 | wordpress | WordPress (inferred) | site-adapter.wordpress@1 | 3599 | reviewed | 4 lossy conversions | - |
| ✅ acx-sleeper | substack | Substack | site-adapter.substack@1 | 2321 | reviewed | 48 lossy conversions | - |
| ✅ anthropic-mapping | next | Next.js (inferred) | extractor.semantic-boundary.v1 | 1751 | reviewed | no byline; 9 lossy conversions | - |
| ✅ arxiv-2609-24983 | unknown | - | site-adapter.arxiv-latexml@1 | 6008 | unreviewed | 594 lossy conversions | - |
| ✅ brendangregg-cpu | custom | - | extractor.semantic-boundary.v1 | 1216 | reviewed | no byline; 2 lossy conversions | - |
| ✅ ciechanowski-gps | custom | - | extractor.semantic-boundary.v1 | 9640 | reviewed | 355 lossy conversions | - |
| ✅ cloudflare-deploy-with-void | unknown | - | site-adapter.cloudflare-blog@1 | 1199 | unreviewed | 29 lossy conversions | - |
| ✅ cloudflare-pingora | custom | - | site-adapter.cloudflare-blog@1 | 2176 | reviewed | 2 lossy conversions | - |
| ✅ codinghorror-nocode | ghost | Ghost 6.64 | site-adapter.ghost@1 | 720 | reviewed | 1 lossy conversions | - |
| ✅ colah-lstm | jekyll | - | extractor.semantic-boundary.v1 | 2244 | reviewed | no byline; 22 lossy conversions | - |
| ✅ csstricks-flexbox | wordpress | Site Kit by Google 1.186.0 | site-adapter.wordpress@1 | 3032 | reviewed | 77 lossy conversions | - |
| ✅ danluu-files | custom | - | extractor.semantic-boundary.v1 | 6339 | reviewed | no date; no byline; 3 lossy conversions | - |
| ✅ distill-featurevis | distill | - | site-adapter.distill@1 | 4423 | reviewed | 315 lossy conversions | - |
| ✅ eugeneyan-llm-patterns | jekyll | - | extractor.semantic-boundary.v1 | 12822 | reviewed | 15 lossy conversions | - |
| ✅ fasterthanlime-golang | custom | - | extractor.semantic-boundary.v1 | 4873 | reviewed | 2011 lossy conversions | - |
| ✅ githubblog-copilotx | wordpress | WordPress 7.1 | extractor.semantic-boundary.v1 | 1198 | reviewed | 1 lossy conversions | - |
| ✅ godev-pipelines | custom | - | extractor.semantic-boundary.v1 | 1871 | reviewed | 28 lossy conversions | - |
| ✅ gradient-icl | ghost | Ghost 5.33 | extractor.semantic-boundary.v1 | 2835 | reviewed | 2 lossy conversions | - |
| ✅ gwern-scaling | custom | Hakyll | extractor.semantic-boundary.v1 | 16730 | reviewed | 153 lossy conversions | - |
| ✅ hamel-evals | quarto | quarto-1.9.38 | site-adapter.quarto-pandoc@1 | 3450 | reviewed | 13 lossy conversions | - |
| ✅ harvard-annotated-transformer | jupyter | pandoc | site-adapter.quarto-pandoc@1 | 2689 | reviewed | no date; no byline; 17 lossy conversions | - |
| ✅ hf-rlhf | custom | - | extractor.semantic-boundary.v1 | 3384 | reviewed | 16 lossy conversions | - |
| ✅ hillelwayne-engineers | hugo | Hugo 0.37.1 | extractor.semantic-boundary.v1 | 4042 | reviewed | no byline; 1 lossy conversions | - |
| ✅ huyenchip-llm-eng | jekyll | Jekyll v3.10.0 | site-adapter.ssg-blog@1 | 5400 | reviewed | nav-like headings: Search and recommendation; 8 lossy conversions | - |
| ✅ interconnects-o1 | substack | Substack | site-adapter.substack@1 | 1979 | reviewed | 78 lossy conversions | - |
| ✅ jalammar-transformer | jekyll | - | extractor.semantic-boundary.v1 | 3979 | reviewed | 55 lossy conversions | - |
| ✅ jaykmody-gpt | custom | WordPress (inferred) | extractor.semantic-boundary.v1 | 6070 | reviewed | no byline; 1 lossy conversions | - |
| ✅ joelonsoftware-test | wordpress | WordPress (inferred) | site-adapter.wordpress@1 | 3567 | reviewed | 14 lossy conversions | - |
| ✅ joshwcomeau-rerender | next | Next.js (inferred) | extractor.semantic-boundary.v1 | 2883 | reviewed | 171 lossy conversions | - |
| ✅ jvns-firecracker | hugo | - | extractor.semantic-boundary.v1 | 2315 | reviewed | 2 lossy conversions | - |
| ✅ jxnl-rag | mkdocs | - | extractor.semantic-boundary.v1 | 2515 | reviewed | 3 lossy conversions | - |
| ✅ karpathy-recipe | jekyll | - | site-adapter.ssg-blog@1 | 3748 | reviewed | no byline; 5 lossy conversions | - |
| ✅ karpathy-rnn | jekyll | - | site-adapter.ssg-blog@1 | 6337 | reviewed | no byline; 60 lossy conversions | - |
| ✅ karpathy-software2 | medium | Medium | site-adapter.medium@1 | 2110 | reviewed | 26 lossy conversions | - |
| ✅ kentcdodds-context | remix | - | extractor.semantic-boundary.v1 | 1292 | reviewed | no byline; 7 lossy conversions | - |
| ✅ latentspace-ai-engineer | substack | Substack | site-adapter.substack@1 | 2325 | reviewed | 234 lossy conversions | - |
| ✅ lesswrong-lethalities | custom | WordPress (inferred) | extractor.semantic-boundary.v1 | 9074 | reviewed | 351 lossy conversions | - |
| ✅ lilian-agent | hugo | - | extractor.semantic-boundary.v1 | 4829 | reviewed | 8 lossy conversions | - |
| ✅ lilian-attention | hugo | - | extractor.semantic-boundary.v1 | 3537 | reviewed | 6 lossy conversions | - |
| ✅ matklad-architecture | jekyll | - | extractor.semantic-boundary.v1 | 629 | reviewed | no byline; 3 lossy conversions | - |
| ✅ medium-backprop | medium | Medium | site-adapter.medium@1 | 1424 | reviewed | 32 lossy conversions | - |
| ✅ mitchellh-large | custom | Next.js (inferred) | extractor.semantic-boundary.v1 | 2058 | reviewed | no byline; 5 lossy conversions | - |
| ✅ mtlynch-google | hugo | - | extractor.semantic-boundary.v1 | 2524 | reviewed | 1 lossy conversions | - |
| ✅ nullprogram-sm | custom | - | extractor.semantic-boundary.v1 | 998 | reviewed | no byline; 16 lossy conversions | - |
| ✅ oneusefulthing-centaurs | substack | Substack | site-adapter.substack@1 | 2042 | reviewed | 62 lossy conversions | - |
| ✅ openai-4o | next | Next.js (inferred) | extractor.semantic-boundary.v1 | 1667 | reviewed | no byline; 444 lossy conversions | - |
| ✅ openai-4o-zh | next | Next.js (inferred) | extractor.semantic-boundary.v1 | 2765 | unreviewed | no byline; 451 lossy conversions | - |
| ✅ overreacted-useeffect | next | Next.js (inferred) | extractor.semantic-boundary.v1 | 7500 | reviewed | no byline; 64 lossy conversions | - |
| ✅ paulgraham-greatwork | custom | - | extractor.semantic-boundary.v1 | 11822 | reviewed | no byline; 31 lossy conversions | - |
| ✅ pragmaticengineer-product | ghost | Ghost 6.64 | site-adapter.ghost@1 | 1792 | reviewed | 1 lossy conversions | - |
| ✅ pytorch-genai2 | jekyll | WordPress 7.1 | extractor.semantic-boundary.v1 | 3025 | reviewed | 2 lossy conversions | - |
| ✅ quanta-understand | wordpress | WordPress (inferred) | extractor.semantic-boundary.v1 | 1803 | reviewed | 25 lossy conversions | - |
| ✅ raschka-selfattention | jekyll | Jekyll v4.2.1 | site-adapter.ssg-blog@1 | 2058 | reviewed | 67 lossy conversions | - |
| ✅ raschka-understanding-llms | substack | Substack | site-adapter.substack@1 | 3396 | reviewed | 255 lossy conversions | - |
| ✅ regehr-ub | wordpress | WordPress (inferred) | site-adapter.wordpress@1 | 3282 | reviewed | 22 lossy conversions | - |
| ✅ ruanyifeng-curl | movabletype | Movable Type  5.2.2 | extractor.semantic-boundary.v1 | 1539 | reviewed | 1 lossy conversions | - |
| ✅ ruanyifeng-weekly | movabletype | Movable Type  5.2.2 | extractor.semantic-boundary.v1 | 4744 | reviewed | 1 lossy conversions | - |
| ✅ ruder-optim | ghost | Ghost 6.64 | site-adapter.ghost@1 | 5994 | reviewed | 1 lossy conversions | - |
| ✅ rustblog-1.0 | custom | - | extractor.semantic-boundary.v1 | 1095 | reviewed | 1 lossy conversions | - |
| ✅ samaltman-ia | custom | Next.js (inferred) | extractor.semantic-boundary.v1 | 1109 | reviewed | no byline; 5 lossy conversions | - |
| ✅ simonw-llms-2024 | django | - | extractor.semantic-boundary.v1 | 6521 | reviewed | 4 lossy conversions | - |
| ✅ simonw-wordcamp | django | - | extractor.semantic-boundary.v1 | 9699 | reviewed | 97 lossy conversions | - |
| ✅ sivers-ff | custom | - | extractor.semantic-boundary.v1 | 495 | reviewed | 1 lossy conversions | - |
| ✅ stratechery-endbeginning | wordpress | Site Kit by Google 1.187.0 | site-adapter.wordpress@1 | 1484 | reviewed | no byline; 1 lossy conversions | - |
| ✅ vickiboykis-gguf | hugo | - | extractor.semantic-boundary.v1 | 4344 | reviewed | no byline; 23 lossy conversions | - |
| ✅ waitbutwhy-ai | wordpress | Site Kit by Google 1.187.0 | site-adapter.wordpress@1 | 7812 | reviewed | 37 lossy conversions | - |
| ✅ webdev-vitals | custom | - | site-adapter.google-devsite@1 | 1861 | reviewed | 9 lossy conversions | - |

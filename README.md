# Pyreline

Jeu de lutte contre les feux de forêt dans le navigateur - three.js, 100 % côté client.

Vous commandez une unité de camions-citernes (vous + 2 renforts IA) dans un monde procédural infini : plaines cultivées, forêts denses, montagnes. Des incendies se déclarent, poussés par le vent et le relief ; à vous de les contenir à la lance, de mouiller des barrières préventives, d'appeler le renfort du secteur, et de coordonner Canadairs et hélicoptère bombardier d'eau depuis la vue aérienne.

## Lancer le jeu

```bash
npm install
npm run dev     # serveur de dev (http://localhost:5173)
npm run build   # build de production dans dist/
```

## Contrôles

### Conduite
| Touche | Action |
|---|---|
| Z Q S D | conduire |
| Espace | frein à main |
| Clic droit (tenir) | viser la lance · clic gauche : arroser |
| G | gyrophares |
| R | retour au chemin |
| H | masquer l'aide |

### Renforts
| Touche | Action |
|---|---|
| C | appeler / renvoyer son unité |
| A / E (tenir) | commander un renfort : clic G y aller, clic D arroser, T lance, X autonome, R rappel |
| W (tenir) | commander toute l'unité |
| B | renfort global du secteur (arrive par la route) |

### Vue aérienne (V)
| Entrée | Action |
|---|---|
| 1-4 | outils : sélection · Canadair · hélico · foudre |
| Clic droit | action de l'outil (sélection/ordres, tracé du largage, peinture de zone, départ de feu) |
| Clic gauche glissé | déplacer la vue · molette : zoom |
| Clic molette / Échap / Ctrl+clic | annuler |

## Architecture

- `src/terrain.js` - monde procédural infini (chunks streamés, biomes par champs de bruit, route, végétation instanciée)
- `src/fire.js` - feu : automate cellulaire creux (seul le front actif est simulé), vent + pente + combustible lu dans les biomes, persistance au streaming
- `src/ai.js`, `src/brigade.js`, `src/convoy.js` - conduite et cerveau pompier des camions IA
- `src/canadair.js`, `src/heli.js` - moyens aériens
- `src/hud.js`, `src/settings.js` - combiné de bord, compas, aide contextuelle, menu paramètres
- `src/main.js` - boucle, caméra, entrées, poste de commandement

## Déploiement

Le build est entièrement statique (aucun serveur, aucune requête externe) : n'importe quel hébergeur statique convient. Sur Cloudflare Pages :

- **Sans repo** : `npx wrangler pages deploy dist`
- **Avec repo Git** (privé ou public) : connecter le repo, build command `npm run build`, output `dist`

## Licence

Copyright (c) 2026 Matéo Busalli.

Code distribué sous licence **GNU AGPL-3.0-or-later** (voir `LICENSE`).
Toute réutilisation, y compris servie sur le réseau, doit rouvrir son code source.

# Insight : réduction du compute et sortie de Neon

## État vérifié le 2 décembre 2026

La base `trigenys_insight` du projet `little-hall-51748511`, branche
`br-gentle-butterfly-b1z9ve9k`, est en PostgreSQL 17.12. Elle occupe
44 253 184 octets (42,2 Mio / 44,3 Mo). Seule l'extension standard `plpgsql`
est installée : aucune extension propriétaire Neon n'a été trouvée.

Les 1 000 dernières opérations couvrent le 24 novembre au 2 décembre.
Le 1er décembre UTC comporte 98 démarrages et 98 suspensions de compute,
soit environ 15,98 heures entre les événements appariés. Ce sont des heures
de fonctionnement, **pas** des CU-heures ni une reconstitution de facture.
La taille du compute réellement utilisée pendant ces périodes manque.
Le plafond configuré est de 2 CU, le minimum de 0,25 CU. Les trois autres
endpoints du projet étaient inactifs lors du contrôle.

Jennifer a changé son plan pour Free le 2 décembre. L'état Free est expliqué
par ce changement ; il ne contredit pas les 5 dollars signalés avant celui-ci.
L'API de consommation n'était pas accessible avec le plan Free lors du
précédent contrôle. Ne pas attribuer la facture de l'organisation entière à
Insight sans ventilation. `pg_stat_statements` est absent : les statistiques
cumulatives des tables ne permettent pas d'attribuer la facture à une requête.

Mesures VPS fournies par Jennifer : 3 819 Mo RAM, 1 860 Mo disponibles,
12 Go de disque libres ; swap 1 856/2 047 Mo utilisé. Ces valeurs sont une
observation, pas une réservation permanente de ressources.

## Réduction des lectures, indépendante du fournisseur

- Accueil FR/EN : cache anonyme d'une heure, séparé par langue ; limite 20,
  profondeur 1, colonnes utiles seulement. Le corps reste lu pour conserver
  le contrôle de présence de la traduction. Les erreurs ne sont pas mises
  en cache comme un résultat vide.
- Publication, dépublication, suppression, modification d'une image, d'un
  auteur ou d'une catégorie : expiration immédiate du cache d'accueil.
  Les lectures CMS, les brouillons et les exports sociaux ne sont pas cachés.
- Le nom public d'un même auteur est lu une fois par requête, avec une
  projection `name` ; aucun dossier utilisateur complet n'est conservé.
- Les archives/recherches utilisent déjà des limites, et les flux/sitemaps
  ont déjà un cache. Le dossier auteur reste plafonné à 1 000 articles.
  Les pages de rubriques paginent par 100. Ces plafonds ne sont pas une
  preuve de faible consommation : mesurer leur trafic avant une suite.
- Les lectures de recommandations d'articles restent un chantier séparé.
  Elles demandent aujourd'hui plus de champs que leur rendu n'en utilise.
- Aucun index n'a été ajouté sur la seule base de scans de petites tables.
  Aucun réglage Neon n'a été modifié, aucune extension installée et aucune
  statistique remise à zéro.

Le déploiement conserve désormais les deux URL de base déjà sur le VPS.
Neon n'est consulté que si **aucune** n'est présente au premier déploiement.
Une configuration partielle ou invalide est refusée sans afficher les secrets.
Une migration validée ne sera donc pas annulée par un déploiement ultérieur.

## Cible retenue pour la préparation

PostgreSQL 17 dédié à Insight sur le VPS existant, volume persistant distinct,
maximum 512 Mio RAM, swap du conteneur désactivé, 1 CPU, pool applicatif 5.
Ne pas réutiliser les bases Auth, LSS, Précis ou GED : leurs données et leur
cycle de vie doivent rester indépendants.

Utiliser l'image officielle `postgres:17-bookworm`, puis enregistrer et fixer
son digest réellement téléchargé avant la mise en production. Réglages de
départ à éprouver : `shared_buffers=64MB`, `work_mem=2MB`,
`maintenance_work_mem=64MB`, `max_connections=20`. Ne pas désactiver `fsync`,
`full_page_writes` ou `synchronous_commit` pour gagner de la mémoire.

La base ne publie aucun port sur l'hôte. Elle rejoint uniquement le réseau
Docker d'Insight sous un alias stable. Le compte applicatif dédié possède
sa base mais n'est ni superutilisateur, ni créateur de rôles ou de bases.
Le secret administrateur est distinct et conservé en fichier privé.
Le conteneur et le volume doivent survivre aux déploiements de l'application
et à son `--remove-orphans` : utiliser un projet Compose distinct.

Cette cible évite une facturation supplémentaire au compute, mais utilise
la capacité déjà payée du VPS et demande sauvegardes et maintenance. Son
coût d'exploitation n'est pas nul. Aucun abonnement nouveau n'est nécessaire.

## Répétition obligatoire avant bascule

La première tentative réelle du 2 décembre a passé les gardes de ressources
(1 975 Mio disponibles, 10 Gio libres) puis échoué pendant `pg_dump`, avant
la création de la cible de restauration. La cause précise n'était pas exposée
par l'ancien message générique. L'application n'a pas basculé ; un dump
partiel éventuel ne constitue pas une sauvegarde validée.

Le diagnostic réel suivant a isolé `tls_certificate_verification`, avant
restauration. Le Dockerfile officiel installe des certificats pour certaines
étapes de construction puis purge les dépendances temporaires : leur présence
à cette étape ne prouve pas celle du bundle dans l'image finale. Les clients
montent désormais en lecture seule le bundle public de confiance Ubuntu
`/etc/ssl/certs/ca-certificates.crt`, après validation de son contenu sur l'hôte.
`verify-full` et le channel binding obligatoire sont conservés. Aucune CA
récupérée sur le serveur distant n'est ajoutée comme nouvelle autorité.

Le mode `--diagnose` utilise uniquement l'image PostgreSQL déjà présente.
Il vérifie la connexion en lecture seule puis un export de schéma jeté,
sans téléchargement, fichier de dump ni base supplémentaire. Il rapporte
les versions client/serveur et une catégorie d'erreur fixe, sans stderr brut,
URL, identifiant ou mot de passe. Ne pas réduire TLS ou le channel binding
pour contourner un échec : utiliser le résultat réel pour traiter sa cause.

Le helper `scripts/rehearse-insight-postgres.py` est destiné au terminal SSH du
VPS, avec `sudo python3`. Par défaut il lit la configuration du conteneur et
les ressources puis affiche uniquement le plan. Avec `--rehearse`, il crée un
dump privé et une restauration **isolée sans réseau ni port**, plafonnée à
512 Mio, puis arrête cette base. Il ne modifie ni `.env`, ni l'application,
ni la source Neon. Il conserve dump, SHA256 et rapport dans
`/opt/trigenys-insight/database-rehearsals/DATE/`, droits 0700/0600.
Il fixe l'ID d'image téléchargé et refuse une source autre que l'endpoint
direct Insight contrôlé. La répétition consomme environ un téléchargement de
l'image PostgreSQL et un export compressé de la petite base, sur le VPS.
Le rapport distingue restauration réussie et comparaison finale complète :
aucune répétition ne vaut autorisation automatique de basculer en production.

La répétition réelle `20261202T145449Z` a ensuite réussi sur le VPS. Le client
et le serveur sont en 17.12 ; l'archive de 6 391 254 octets a été restaurée
dans la cible isolée, puis cette cible a été arrêtée. Le rapport compte
132 articles, 256 lignes localisées, 129 exports sociaux, 517 sources,
256 médias et zéro job. Empreinte SHA256 de l'archive :
`9c7ae86bf120b03539453307307dc5cf07d0f04e8f298ef019335ad134327958`.
L'application et Neon n'ont pas changé. La source étant restée accessible
en écriture, ce succès ne prouve pas encore l'égalité finale des empreintes
et séquences ; il ne constitue ni une bascule ni une sauvegarde hors VPS.

1. Relever de nouveau RAM, disque, image et réseau réellement utilisés.
   Exiger au moins 1 200 Mo disponibles et 4 Go libres ; limiter les clients
   de copie à 256 Mo et la nouvelle base à 512 Mo. Pas de build sur le VPS.
2. Créer une base de répétition isolée, non exposée, avec un volume propre et
   des secrets aléatoires. Ne pas écraser une base ou un volume déjà présent.
3. Depuis le VPS, effectuer un `pg_dump -Fc --no-owner --no-acl` complet via
   la connexion **directe**. Transmettre les identifiants par environnement ou
   fichier privé, jamais par argument, console ou conversation.
4. Conserver le dump sous un dossier 0700, fichier 0600 ; calculer son SHA256.
   Ne jamais envoyer le dump, les URL ou l'environnement dans GitHub,
   des logs CI, le bucket public de médias ou une Library non chiffrée.
5. Restaurer le dump dans la base vide avec `pg_restore --no-owner --no-acl
   --single-transaction --exit-on-error`. Relever le résultat et les ressources.
6. Utiliser `scripts/verify-database-copy.mjs` avec `SOURCE_DATABASE_URL` et
   `TARGET_DATABASE_URL` en environnement privé. Il ouvre des transactions
   de lecture seule et compare toutes les tables publiques : nombre de lignes,
   empreintes SHA256 ordonnées, séquences, colonnes, contraintes et index.
   Aucun contenu, jeton ou mot de passe ne figure dans le rapport.
7. Les écritures concurrentes peuvent légitimement faire diverger une copie
   de son origine. La vérification finale exige une source quiescente ; une
   simple égalité des nombres de lignes ne valide jamais la restauration.
8. Vérifier aussi le propriétaire et les droits du rôle applicatif, les pages
   FR/EN, les médias publics, les lectures CMS et les exports Buffer sur une
   instance privée. Les sauvegardes ne copient pas les images R2, qui restent
   à leurs URL existantes. Aucun export social n'est recréé.

La CI `Database copy verification` n'utilise que des données factices et un
PostgreSQL 17 jetable. Elle teste un vrai dump/restauration et exige le rejet
d'un contenu changé à nombre de lignes égal, d'une séquence retardée et d'une
clé étrangère absente. Ce test ne remplace pas une restauration du stock réel.
Un test TLS supplémentaire crée uniquement une PKI et un serveur PostgreSQL
jetables dans le runner : CA approuvée acceptée, CA inconnue et mauvais nom
d'hôte refusés. Il utilise les mêmes clients avec leur montage de confiance.

## Sauvegarde chiffrée avant bascule

Le bucket Standard `trigenys-insight-backups-private`, compte Cloudflare
existant `28007ba3301ed34cfeb04c2a19b68e9f`, a été créé le 2 décembre pour
les sauvegardes uniquement. L'accès `r2.dev` est désactivé et aucun domaine
personnalisé n'est attaché. Sa création ne signifie pas qu'une archive y a
déjà été déposée. Ne pas créer de route publique ou y associer le Worker médias.

`scripts/backup-insight-rehearsal.py` sauvegarde seulement une archive de
répétition déjà restaurée avec succès. Il ne se connecte à aucune base,
ne relit pas Neon, ne redémarre pas l'application et ne change pas `.env`.
Il vérifie le rapport, le format PGDMP et les empreintes avant l'envoi.
Le client officiel Restic 0.20.0, téléchargé sur le VPS, est fixé à son ID
d'image réel puis plafonné à 256 Mio sans swap et 1 CPU. Tous les fichiers
sources, le mot de passe et les certificats Ubuntu sont montés en lecture
seule ; TLS n'est pas réduit et les sorties privées restent masquées.

Dans Cloudflare R2 > Manage API tokens, créer un accès **Object Read & Write**
limité à ce seul bucket. Saisir l'Access Key ID et le Secret Access Key dans
les invites masquées du terminal SSH, jamais dans la conversation, une commande
ou GitHub. Choisir un mot de passe de sauvegarde long, puis le conserver aussi
dans un gestionnaire de mots de passe hors du VPS. Les identifiants et la clé
locale restent dans `database-backups/` sous droits 0700/0600. Ils ne changent
pas les secrets du site ou du Worker médias.

Après installation du helper revu sur le VPS :

```bash
sudo python3 /chemin/backup-insight-rehearsal.py --plan 20261202T145449Z
sudo python3 /chemin/backup-insight-rehearsal.py --setup --backup 20261202T145449Z
```

`--setup` initialise uniquement un dépôt absent. Une erreur de mot de passe,
de jeton, de TLS ou de transport ne déclenche aucune réinitialisation.
Si la première tentative a déjà conservé sa configuration privée, elle est
réutilisée ; les clés existantes ne sont jamais écrasées. Les relances après
initialisation utilisent `--backup RUN`, sans `--setup`.

Un succès exige un snapshot confirmé, `restic check --read-data`, puis le
téléchargement et le déchiffrement des trois fichiers dans des fichiers
temporaires privés. Chaque empreinte doit être strictement identique.
Le rapport `database-rehearsals/RUN/offsite-proof.json` n'est écrit qu'après
ces contrôles et ne contient aucun secret. Un simple upload ne suffit pas.
La CI réalise cet aller-retour sur un dépôt local et des données factices,
réseau du client coupé, et vérifie le refus d'un mauvais mot de passe.
Cela teste le client sans prétendre valider l'accès R2 réel du VPS.

Cette première étape ne configure **pas encore** de sauvegarde quotidienne.
Avant la bascule, installer et tester une sauvegarde quotidienne de la future
base locale, puis une rétention de quatorze jours vérifiée. Conserver le
snapshot de migration séparément. Utiliser les politiques Restic, jamais une
expiration générique des objets R2 qui pourrait supprimer des blocs partagés.
Aucune purge, suppression de snapshot ou règle d'expiration n'est effectuée
par ce helper. La base source Neon et l'archive locale restent conservées.

Références : [Restic — dépôt S3](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html#s3-compatible-storage),
[Restic — scripts et codes de retour](https://restic.readthedocs.io/en/stable/075_scripting.html),
[Cloudflare — accès S3](https://developers.cloudflare.com/r2/get-started/s3/).

## Bascule contrôlée et retour arrière

La préparation et les lectures ci-dessus ne basculent pas la production.
Après réussite de la répétition et vérification d'une sauvegarde hors du VPS,
faire approuver le créneau de maintenance et le résultat concret.

1. Geler tous les writers, y compris l'application, les publications différées
   et le tracking. Le worker externe ne doit pas pouvoir écrire pendant la copie.
   Conserver les jobs/export IDs ; les réservations ne sont ni annulées ni déplacées.
2. Faire le dump final de la source arrêtée en écriture, restaurer une cible vide,
   vérifier les empreintes et séquences, puis lancer `ANALYZE` sur la cible.
3. Conserver une copie privée de `.env` et les identifiants des images ; changer
   uniquement les deux URL de base. Conserver `PAYLOAD_SECRET`, OAuth, Buffer,
   clés stables, slugs, versions, sources, IDs et langues. Ne pas lancer de
   migration de schéma Payload pour une simple copie PostgreSQL vers PostgreSQL.
4. Tester l'application sur un port **loopback privé distinct**, avant de rendre
   l'ingress public et les writers à nouveau accessibles. Le healthcheck `/`
   qui renvoie une redirection ne suffit pas : lire les pages FR/EN et le CMS.
5. Avant réouverture aux écritures, un échec permet de restaurer les URL Neon.
   **Après la première écriture sur la nouvelle base, ce retour n'est plus sûr** :
   geler les writers et recopier/réconcilier les nouvelles données avant toute
   inversion. Ne jamais prétendre qu'un simple changement d'URL suffit alors.
6. Conserver la source Neon et son accès privés pendant la période de contrôle.
   Ne supprimer aucun projet, branche, rôle, volume ou ancien dump dans ce suivi.

Avant réouverture, configurer une sauvegarde quotidienne chiffrée hors du VPS,
avec destination privée et clé de récupération conservée séparément, rétention
définie et test de restauration. Le bucket public `trigenys-insight-media` est
formellement exclu comme destination de sauvegarde de la base.
Une sauvegarde locale seule ne protège pas contre la perte du VPS.

## Vérifier la baisse réelle

Noter l'heure du déploiement des optimisations, puis comparer à trafic comparable
les réveils/temps actifs Neon et les requêtes applicatives. La réduction de
lectures testée en CI n'est pas un pourcentage de facture économisé.
Après une bascule réellement validée, surveiller RAM, swap, CPU, latence,
connexions PostgreSQL et sauvegardes. La migration n'est terminée qu'après ces
contrôles réels, pas à l'ouverture de la PR.

Références : [Neon — coûts](https://neon.com/docs/introduction/cost-optimization),
[PostgreSQL 17 — sauvegardes](https://www.postgresql.org/docs/17/backup-dump.html),
[Next.js — cache](https://nextjs.org/docs/app/api-reference/functions/unstable_cache),
[expiration immédiate](https://nextjs.org/docs/app/api-reference/functions/revalidateTag).

Le montage de confiance concerne uniquement les clients de copie éphémères ;
le conteneur applicatif et ses URL de base restent inchangés pendant l'essai.

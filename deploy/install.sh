#!/usr/bin/env bash
# Première installation d'ISD sur un serveur Ubuntu (22.04 ou 24.04) neuf.
# À lancer depuis le dossier deploy :  sudo ./install.sh
# - installe Docker, Git, le pare-feu et un fichier d'échange (swap)
# - sécurise le serveur (harden.sh) et programme la copie chiffrée des sauvegardes hors serveur
# - crée deploy/.env avec des secrets générés aléatoirement (une seule fois)
# - compile le site et démarre tous les services (via update.sh)
set -euo pipefail
cd "$(dirname "$0")"

if [ "$(id -u)" -ne 0 ]; then
  echo "Lancez ce script avec sudo : sudo ./install.sh"
  exit 1
fi

echo "== 1/4 Logiciels (Docker, Git, pare-feu, rclone)"
apt-get update -qq
apt-get install -y -qq docker.io docker-compose-v2 git ufw rsync openssl curl rclone >/dev/null
systemctl enable --now docker

echo "== 2/4 Pare-feu : seuls SSH, HTTP et HTTPS sont ouverts"
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw allow 443/udp >/dev/null
ufw --force enable >/dev/null
# Mises à jour de sécurité automatiques, fail2ban, SSH par clé uniquement (si une clé est installée).
./harden.sh

# La compilation du site demande de la mémoire : 2 Go d'échange sur les petits serveurs.
if ! swapon --show | grep -q .; then
  echo "   + fichier d'échange de 2 Go"
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "== 3/4 Configuration"
if [ -f .env ]; then
  echo "   deploy/.env existe déjà : conservé (secrets inchangés)."
else
  read -rp "   Nom de domaine du site (ex. isd-ci.com, sans www) : " DOMAIN
  read -rp "   Email de contact pour le certificat HTTPS : " ACME_EMAIL
  read -rp "   Numéro Mobile Money d'ISD (ex. +2250700000000) : " ISD_NUMBER
  read -rp "   Numéro WhatsApp d'ISD pour le site (ex. 2250700000000, vide pour aucun) : " WHATSAPP_ISD
  umask 077
  cat > .env <<EOF
DOMAIN=${DOMAIN}
ACME_EMAIL=${ACME_EMAIL}
ISD_MOBILE_MONEY_NUMBER=${ISD_NUMBER}
# Noms de marchand ISD tels qu'affichés sur les reçus (ex. Wave « Marchand … »), séparés par des
# virgules ; une entrée en chiffres = numéro marchand ISD. Sert à reconnaître ISD comme bénéficiaire ;
# un reçu payeur n'est jamais validé automatiquement (attestation de l'équipe requise).
ISD_MERCHANT_NAMES=
WHATSAPP_ISD=${WHATSAPP_ISD}
MONGO_PASSWORD=$(openssl rand -hex 24)
JWT_SECRET=$(openssl rand -hex 64)
# Ne JAMAIS changer après la mise en ligne : les messages bloqués du chat deviendraient illisibles.
CHAT_ENCRYPTION_KEY=$(openssl rand -hex 32)
# Clé distincte pour les photos de vérification d'identité.
IDENTITY_ENCRYPTION_KEY=$(openssl rand -hex 32)
CINETPAY_APIKEY=
CINETPAY_SITE_ID=
EOF
  echo "   deploy/.env créé (lisible par root uniquement). Gardez-en une copie en lieu sûr."
fi
# Clé des photos de vérification d'identité (ajoutée aussi aux installations existantes).
if ! grep -q '^IDENTITY_ENCRYPTION_KEY=' .env; then
  {
    echo "# Clé distincte pour les photos de vérification d'identité."
    echo "IDENTITY_ENCRYPTION_KEY=$(openssl rand -hex 32)"
  } >> .env
fi
# Noms de marchand ISD sur les reçus (facultatif, ajouté vide aux installations existantes).
if ! grep -q '^ISD_MERCHANT_NAMES=' .env; then
  {
    echo "# Noms de marchand ISD sur les reçus (Wave « Marchand … »), séparés par des virgules ; reconnaissance seulement, jamais de validation automatique d'un reçu payeur."
    echo "ISD_MERCHANT_NAMES="
  } >> .env
fi
# Liste d'interdiction des comptes fermés (ajoutée aussi aux installations existantes).
# Ne JAMAIS la changer : la liste existante deviendrait inopérante.
if ! grep -q '^BLOCKLIST_SECRET=' .env; then
  {
    echo "# Liste d'interdiction des comptes fermés : ne JAMAIS changer."
    echo "BLOCKLIST_SECRET=$(openssl rand -hex 32)"
  } >> .env
fi
# Clé de la fiche enfant du calendrier (ajoutée aussi aux installations existantes).
if ! grep -q '^CHILD_DATA_KEY=' .env; then
  {
    echo "# Fiche enfant (données de santé de mineurs) : clé distincte, 64 caractères hexadécimaux."
    echo "CHILD_DATA_KEY=$(openssl rand -hex 32)"
  } >> .env
fi
# Copie chiffrée des sauvegardes hors du serveur (ajoutée aussi aux installations existantes).
if ! grep -q '^BACKUP_PASSPHRASE=' .env; then
  {
    echo "# Copie hors serveur : nom du stockage rclone (ex. isd-offsite:sauvegardes-isd), vide = désactivée."
    echo "BACKUP_REMOTE="
    echo "# Chiffre les copies hors serveur. Sans elle, ces copies sont illisibles : gardez-la avec ce fichier."
    echo "BACKUP_PASSPHRASE=$(openssl rand -hex 32)"
  } >> .env
fi
chmod 600 .env
printf '%s\n' "# ISD : copie chiffrée des sauvegardes hors du serveur, chaque nuit" \
  "30 4 * * * root $(pwd)/offsite.sh >> /var/log/isd-offsite.log 2>&1" > /etc/cron.d/isd-offsite
chmod 644 /etc/cron.d/isd-offsite
mkdir -p site backups

echo "== 4/4 Compilation du site et démarrage"
./update.sh --no-pull

echo
echo "Installation terminée. Étape suivante : créer le compte administrateur (voir README.md)."

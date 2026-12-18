#!/bin/bash
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js غير مثبت. حمّله من https://nodejs.org (LTS)"
  read -n 1 -s -r -p "اضغط أي زر للإغلاق"
  exit 1
fi
if [ ! -f bin/mediamtx ] || [ ! -f .env ]; then npm run setup; fi
npm start

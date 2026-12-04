#!/bin/sh
# Copy the static site into the publish folder. No install, no bundling.
set -eu
rm -rf dist
mkdir dist
cp -R ../../public/. dist/
echo "netlify: copied $(find dist -type f | wc -l | tr -d ' ') files from public/"

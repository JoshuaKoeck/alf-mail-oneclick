# Stalwart as it comes, with one change: it starts configured instead of in its setup wizard.
# The mail panel does the rest (domains, DKIM, accounts, certificates) over Stalwart's own API.
FROM stalwartlabs/stalwart:v1.3
COPY --chmod=755 start.sh /usr/local/bin/start.sh
ENTRYPOINT ["/usr/local/bin/start.sh"]

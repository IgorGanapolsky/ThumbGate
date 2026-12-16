---
"thumbgate": patch
---

Cluster changes are gated (#6352): `kubectl delete`, `apply --prune`, `replace --force`, scale to zero, drain and `helm uninstall` ask by default and deny in strict mode; deleting namespaces, volumes, nodes, CRDs or `--all`, and any delete aimed at production, deny. Production targets (context, namespace, kubeconfig or manifest path matching `THUMBGATE_PROD_PATTERN`, default prod|production|prd|live) raise a change one level.

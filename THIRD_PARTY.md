# Third-party components

npm installs dependencies from the lockfile. Each dependency remains subject to its own license. The proposed project license cannot replace those licenses. When redistributing a packaged frontend or container, include the applicable notices from the packages used to build it and the applicable base-image notices.

This candidate omits the original bundled carrier OpenAPI files, owner-supplied customs catalog, internal SOPs, visual evidence, and original corporate brand assets. Carrier names and standard protocol identifiers are used descriptively. Mock response structures exercise protocol semantics. The Owner must confirm rights to release the implementation and any fixtures derived from carrier sample structures. The Owner must also approve the Community Edition name and proposed license before distribution.

Approved Community knowledge documents describe this project's simulations. They are not carrier documentation or operational guidance for live shipments.

## Dependency review

The installed Linux dependency set declares MIT, ISC, 0BSD, BSD-2-Clause, BSD-3-Clause, Apache-2.0, Unlicense and MIT/Zlib licenses. It also includes MPL-2.0 packages (`lightningcss`, its native bindings and `web-push`) and LGPL-3.0-or-later library binaries (`@img/sharp-libvips-*`). Before distributing a binary or container, review MPL covered-file and LGPL library distribution obligations, preserve notices and applicable source or relinking availability, and audit the dependency set for each target platform. The source-only review snapshot bundles no installed dependencies, built frontend, browser binary or base image.

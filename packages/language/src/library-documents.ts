import type { URI } from 'langium';
import { PLUGIN_MODULE_NAME } from './constants';

/**
 * Tracks the library documents: the standard library and the plugin documents, as opposed to the
 * user's own schema files. They're recorded where they're loaded, since that's what tells them apart
 * from the user's documents, whatever their file names.
 */
export class LibraryDocuments {
    private readonly uris = new Set<string>();
    private readonly requested = new Set<string>();

    /**
     * Records a library document that the caller asked to load, so it applies to the schema being
     * loaded whether or not the schema declares it.
     */
    markRequested(uri: URI) {
        this.mark(uri);
        this.requested.add(uri.toString());
    }

    /**
     * Checks if the document at the URI was recorded with {@link markRequested}.
     */
    isRequestedDocument(uri: URI) {
        return this.requested.has(uri.toString());
    }

    /**
     * Records that the document at the URI is a library document: the standard library or a plugin
     * document, rather than one of the user's schema files.
     */
    mark(uri: URI) {
        this.uris.add(uri.toString());
    }

    /**
     * Checks if the document at the URI is a library document: the standard library or a plugin
     * document.
     */
    isLibraryDocument(uri: URI | undefined) {
        if (!uri) {
            return false;
        }
        if (this.uris.has(uri.toString())) {
            return true;
        }
        // a plugin document installed as a package, which a language server can also reach through
        // other paths, like those of a workspace's symlinked packages
        return uri.path.endsWith(`/${PLUGIN_MODULE_NAME}`) && uri.path.includes('/node_modules/');
    }
}

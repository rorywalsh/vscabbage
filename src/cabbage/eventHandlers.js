
// MIT License
// Copyright (c) 2024 rory Walsh
// See the LICENSE file for details.


// Imports variables from the sharedState.js file
// - cabbageMode: Determines if widgets are draggable.
// - vscode: Reference to the VSCode API, null in plugin mode.
// - widgets: Array holding all the widgets in the current form.
import { cabbageMode, vscode, widgets, postMessageToVSCode } from "./sharedState.js";

// Imports utility and property panel modules
import { CabbageUtils, CabbageColours } from "../cabbage/utils.js";
import { widgetClipboard } from "../widgetClipboard.js";
import { screenToFormCoordinates } from "../cabbage/zoom.js";

import { WidgetManager } from "../cabbage/widgetManager.js";
import { Cabbage } from "../cabbage/cabbage.js";

// Declare PropertyPanel variable and a promise to track its loading
let PropertyPanel;

const loadPropertyPanel = async () => {
    if (!PropertyPanel) {
        try {
            const module = await import("../propertyPanel.js");
            PropertyPanel = module.default || module.PropertyPanel;
        } catch (error) {
            console.error("Error loading PropertyPanel:", error);
            throw error; // Re-throw to be caught by the caller
        }
    }
    return PropertyPanel;
};

if (vscode !== null) {
    propertyPanelPromise = import("../propertyPanel.js")
        .then(module => {
            PropertyPanel = module.default || module.PropertyPanel;
            return PropertyPanel;
        })
        .catch(error => {
            console.error("Error loading PropertyPanel:", error);
        });
} else {
}

// Global set to keep track of selected elements in the form.
export let selectedElements = new Set();



/**
 * Handles pointer down events on widget elements.
 * Toggles selection state if Alt/Shift key is held, otherwise selects the widget exclusively.
 * @param {PointerEvent} e - The pointer down event.
 * @param {HTMLElement} widgetDiv - The widget element being clicked.
 */
export async function handlePointerDown(e, widgetDiv) {
    // Cmd/Meta key: toggle widget in/out of selection (multi-select)
    // Shift key: reserved for drag-to-select
    // No modifier: exclusive selection (replace existing selection)
    if (e.metaKey || e.ctrlKey) {
        widgetDiv.classList.toggle('selected');
        updateSelectedElements(widgetDiv);
    } else if (!e.shiftKey && !widgetDiv.classList.contains('selected')) {
        // Clear all other selections and select the clicked widget exclusively
        selectedElements.forEach(element => element.classList.remove('selected'));
        selectedElements.clear();
        widgetDiv.classList.add('selected');
        selectedElements.add(widgetDiv);
    }

    // Wait for PropertyPanel to be loaded before using it
    try {
        const foundId = CabbageUtils.findValidId(e);
        if (PropertyPanel && cabbageMode === 'draggable') {
            const PP = await loadPropertyPanel();
            if (PP && typeof PP.updatePanel === 'function') {
                // Collect all selected widget IDs for multi-widget editing
                const selectedIds = Array.from(selectedElements).map(el => el.id);
                await PP.updatePanel(vscode, {
                    eventType: "click",
                    name: foundId,
                    selection: selectedIds.length > 0 ? selectedIds : [foundId],
                    bounds: {}
                }, widgets);
            } else {
                console.error("PropertyPanel.updatePanel is not available");
            }
        }
    } catch (error) {
        console.error("Error while using PropertyPanel in handlePointerDown:", error);
    }
}

/**
 * Updates the selectedElements set based on the current selection state of a widget.
 * @param {HTMLElement} widgetDiv - The widget element to update.
 */
export function updateSelectedElements(widgetDiv) {
    if (widgetDiv.classList.contains('selected')) {
        selectedElements.add(widgetDiv);
    } else {
        selectedElements.delete(widgetDiv);
    }
}

/**
 * Non-throwing widget lookup by DOM element id. Matches props.id first,
 * then falls back to the channel id. Unlike CabbageUtils.getChannelId
 * (which throws for widgets with an incomplete channels array), this is
 * safe to use inside Array.find/findIndex predicates.
 * @param {string} elementId - The DOM element id to match.
 * @returns {object|undefined} The widget instance, if found.
 */
function findWidgetByElementId(elementId) {
    if (!elementId) {
        return undefined;
    }
    return widgets.find(w => {
        if (!w || !w.props) {
            return false;
        }
        if (w.props.id === elementId) {
            return true;
        }
        try {
            return CabbageUtils.getWidgetDivId(w.props) === elementId;
        } catch (e) {
            return false;
        }
    });
}

/**
 * Reports a group/ungroup failure both to the devtools console and to the
 * VS Code extension, which surfaces it via showErrorMessage. Grouping used
 * to fail silently (unhandled rejection), leaving a half-applied state.
 */
function reportGroupError(operation, error) {
    const detail = (error && error.message) ? error.message : String(error);
    console.error(`Cabbage: ${operation} failed:`, error);
    try {
        postMessageToVSCode({
            command: 'groupOperationError',
            text: `${operation} failed: ${detail}`
        });
    } catch (e) {
        console.error('Cabbage: failed to report group error to VS Code:', e);
    }
}

/**
 * Groups the currently selected widgets into a container widget
 */
async function groupSelectedWidgets() {
    // Do not allow grouping while in play/performance mode
    if (cabbageMode === 'play') {
        console.warn('Cabbage: groupSelectedWidgets prevented while in play mode');
        return;
    }
    if (selectedElements.size < 2) {
        console.warn("Cabbage: Need at least 2 widgets to group");
        return;
    }

    try {
        // Ensure PropertyPanel is loaded for minimization
        await loadPropertyPanel();


        // Find existing container widgets (groupBox or image) in the selection
        let containerWidget = null;
        const childWidgets = [];

        selectedElements.forEach(element => {
            const widget = findWidgetByElementId(element.id);
            if (widget && !widget.props.parentChannel) { // Only consider top-level widgets
                if ((widget.props.type === "groupBox" || widget.props.type === "image") && !containerWidget) {
                    // Use the first groupBox or image as the container
                    containerWidget = widget;
                } else {
                    // All other widgets become children
                    childWidgets.push({ widget, element });
                }
            }
        });

        if (childWidgets.length === 0) {
            console.warn("Cabbage: No widgets to group as children");
            return;
        }

        // If no existing container found, create a new groupBox
        let containerId;
        let containerBounds;
        let isNewContainer = false;

        if (!containerWidget) {
            // Calculate bounds that encompass all selected widgets
            let minLeft = Infinity, minTop = Infinity, maxRight = -Infinity, maxBottom = -Infinity;

            selectedElements.forEach(element => {
                const widget = findWidgetByElementId(element.id);
                if (widget && !widget.props.parentChannel) {
                    const bounds = widget.props.bounds;
                    minLeft = Math.min(minLeft, bounds.left);
                    minTop = Math.min(minTop, bounds.top);
                    maxRight = Math.max(maxRight, bounds.left + bounds.width);
                    maxBottom = Math.max(maxBottom, bounds.top + bounds.height);
                }
            });

            // Create container bounds with some padding
            containerBounds = {
                left: minLeft - 10,
                top: minTop - 10,
                width: (maxRight - minLeft) + 20,
                height: (maxBottom - minTop) + 20
            };

            // Create a new groupbox container widget. The channel id must be
            // set explicitly via the channels array: without it the merged
            // GroupBox defaults keep channels[0].id as "groupbox", which
            // breaks DOM lookups and collides in the CSD on repeat grouping.
            containerId = CabbageUtils.getUniqueId("groupBox", widgets);
            const containerProps = {
                id: containerId,
                type: "groupBox",
                bounds: containerBounds,
                channels: [{ id: containerId }],
                text: "Group",
                colour: { fill: "#cccccc", stroke: "#000000" },
                fontColour: { fill: "#000000" },
                children: [],
                currentCsdFile: WidgetManager.getCurrentCsdPath(),
                index: 0
            };

            // Insert the new container widget. insertWidget returns the widget
            // props; the actual widget instance is pushed into the shared
            // `widgets` array, so resolve the instance there.
            await WidgetManager.insertWidget("groupBox", containerProps, WidgetManager.getCurrentCsdPath());
            containerWidget = findWidgetByElementId(containerId);
            if (!containerWidget) {
                throw new Error(`newly created container "${containerId}" not found in widgets array`);
            }
            isNewContainer = true;
        } else {
            // Use existing container
            containerId = CabbageUtils.getWidgetDivId(containerWidget.props);
            containerBounds = containerWidget.props.bounds;
        }

        // Initialize children array if it doesn't exist
        if (!containerWidget.props.children) {
            containerWidget.props.children = [];
        }

        // Convert selected widgets to children with relative positions
        // NOTE: removal below uses the live widget instance and its DOM
        // element directly — never re-derived ids. Re-resolving by id here
        // silently missed in the past (id/channel drift across awaits),
        // leaving ghost duplicates of the original widgets behind.
        childWidgets.forEach(({ widget, element }) => {
            const relativeBounds = {
                left: widget.props.bounds.left - containerBounds.left,
                top: widget.props.bounds.top - containerBounds.top,
                width: widget.props.bounds.width,
                height: widget.props.bounds.height
            };

            // Minimize the current props to strip defaults and runtime properties
            // This ensures children only include non-default properties from the current state
            let minimizedProps = widget.props;
            if (PropertyPanel && typeof PropertyPanel.minimizePropsForWidget === 'function') {
                minimizedProps = PropertyPanel.minimizePropsForWidget(widget.props, widget);
                // Also apply exclusions to remove runtime properties like parameterIndex, value, etc.
                minimizedProps = PropertyPanel.applyExcludes(minimizedProps, PropertyPanel.defaultExcludeKeys);
            } else {
                console.warn("Cabbage: PropertyPanel.minimizePropsForWidget not available, using full props");
            }

            const childProps = {
                ...minimizedProps,
                bounds: relativeBounds
            };

            // Remove properties that shouldn't be in children
            delete childProps.parentChannel;
            delete childProps.currentCsdFile;

            containerWidget.props.children.push(childProps);

            // Remove from top-level widgets array. Match by instance identity
            // first (instances are stable — updateWidget mutates props in
            // place); fall back to DOM-id matching for stale references.
            const childDivId = CabbageUtils.getWidgetDivId(widget.props);
            let widgetIndex = widgets.indexOf(widget);
            if (widgetIndex === -1) {
                widgetIndex = widgets.findIndex(w => w && w.props && CabbageUtils.getWidgetDivId(w.props) === childDivId);
            }
            WidgetManager.unmountWidget(widget);

            if (widgetIndex !== -1) {
                widgets.splice(widgetIndex, 1);
            } else {
                console.error(`Cabbage: Group failed to remove "${childDivId}" from widgets array (instance and id lookup both missed)`);
            }

            // Remove from DOM via the live selected element — the div object
            // itself can't suffer an id mismatch. Fall back to id lookup.
            let removedFromDom = false;
            if (element && typeof element.remove === 'function' && element.isConnected) {
                element.remove();
                removedFromDom = true;
            } else {
                const widgetDiv = CabbageUtils.getWidgetDiv(widget.props);
                if (widgetDiv) {
                    widgetDiv.remove();
                    removedFromDom = true;
                }
            }
            if (!removedFromDom) {
                console.error(`Cabbage: Group failed to remove "${childDivId}" from DOM (live element and id lookup both missed)`);
            }
        });

        // Store the minimized children for sending to VSCode (before insertChildWidgets expands them)
        // Also store them on the widget so future updates (like moves) use the minimized version
        const minimizedChildren = JSON.parse(JSON.stringify(containerWidget.props.children));
        containerWidget.serializedChildren = minimizedChildren;

        // Update the container's HTML to reflect it now has children (this will update styling)
        const containerDivId = CabbageUtils.getWidgetDivId(containerWidget.props);
        const containerDiv = document.getElementById(containerDivId);
        if (containerDiv) {
            // Get the container widget instance and update its HTML
            const containerInstance = containerDiv.cabbageInstance || findWidgetByElementId(containerDivId);
            if (containerInstance && typeof containerInstance.getInnerHTML === 'function') {
                containerDiv.innerHTML = containerInstance.getInnerHTML();
                // Also store minimized children on the instance used for updates
                containerInstance.serializedChildren = minimizedChildren;
            } else if (containerInstance) {
                containerInstance.serializedChildren = minimizedChildren;
            }

            // Use insertChildWidgets to properly render the children
            await WidgetManager.insertChildWidgets(containerWidget, containerDiv);
        } else {
            console.error("Cabbage: Container div not found:", containerDivId);
        }


        // Persist the container to the CSD file with a SINGLE updateWidgetProps
        // post. The extension debounces these messages (150ms), so the old
        // two-post sequence (container first, children second) raced: the
        // first post was cancelled and only the delta survived.
        // For a new container the payload must be complete (it doesn't exist
        // in the CSD yet): prefer the minimized `originalProps` (deltas) with
        // identity fields and children attached. For an existing container a
        // delta is enough — the extension deep-merges it.
        // Use the minimized children snapshot, not the expanded ones from
        // insertChildWidgets.
        let containerUpdatePayload;
        if (isNewContainer) {
            const src = containerWidget.originalProps || containerWidget.props;
            // Clone to avoid mutating instance data
            containerUpdatePayload = JSON.parse(JSON.stringify(src || {}));
            if (!containerUpdatePayload.id) containerUpdatePayload.id = containerId;
            if (!containerUpdatePayload.type) containerUpdatePayload.type = containerWidget.props.type;
            if (!containerUpdatePayload.channels || containerUpdatePayload.channels.length === 0) {
                containerUpdatePayload.channels = [{ id: containerId }];
            }
        } else {
            containerUpdatePayload = {
                id: containerId,
                type: containerWidget.props.type,
                // Include channels for identification
                channels: Array.isArray(containerWidget.props.channels)
                    ? containerWidget.props.channels.map(c => ({ id: c.id }))
                    : [{ id: containerId }]
            };
        }
        containerUpdatePayload.children = minimizedChildren;

        postMessageToVSCode({
            command: 'updateWidgetProps',
            text: JSON.stringify(containerUpdatePayload)
        });

        // Ensure all references to this container in the widgets array have the minimized children
        widgets.forEach(w => {
            if (w && w.props && CabbageUtils.getWidgetDivId(w.props) === containerDivId) {
                w.serializedChildren = minimizedChildren;
            }
        });

        // Clear selection
        selectedElements.forEach(element => element.classList.remove('selected'));
        selectedElements.clear();
    } catch (error) {
        reportGroupError('Group', error);
    }
}

/**
 * Ungroups the currently selected container widget, extracting its children back to top level
 */
async function ungroupSelectedWidgets() {
    if (selectedElements.size !== 1) {
        console.warn("Cabbage: Can only ungroup one container at a time");
        return;
    }

    try {
        const selectedElement = Array.from(selectedElements)[0];
        const containerWidget = findWidgetByElementId(selectedElement.id);

        if (!containerWidget || !containerWidget.props.children || containerWidget.props.children.length === 0) {
            console.warn("Cabbage: Selected widget is not a container with children");
            return;
        }

        // Only allow ungrouping of groupBox or image widgets that have children
        if (containerWidget.props.type !== "groupBox" && containerWidget.props.type !== "image") {
            console.warn("Cabbage: Can only ungroup groupBox or image containers");
            return;
        }


        // Load PropertyPanel for minimization
        const PP = await loadPropertyPanel();
        if (!PP) {
            throw new Error('PropertyPanel not available for ungrouping');
        }

        // First, remove existing child DOM elements from the container and re-parent them to MainForm
        const mainForm = document.getElementById('MainForm');
        if (!mainForm) {
            throw new Error('MainForm not found during ungroup');
        }

        const containerDivId = CabbageUtils.getWidgetDivId(containerWidget.props);

        // Collect one CSD payload per extracted child plus a final container
        // payload. They are sent as a SINGLE batch post: the extension
        // debounces updateWidgetProps (150ms), so individual posts would
        // collapse and all but the last child would be lost from the CSD.
        const batchedPayloads = [];

        const minimizeForCsd = (props, widgetInstance) => {
            try {
                let minimized = PP.minimizePropsForWidget(props, widgetInstance);
                minimized = PP.applyExcludes(minimized, PP.defaultExcludeKeys);
                return JSON.stringify(minimized);
            } catch (e) {
                console.error('Cabbage: Failed to minimize props, falling back to full props:', e);
                return JSON.stringify(props);
            }
        };

        // Process each child widget
        const childrenPromises = containerWidget.props.children.map(async (childProps) => {
            // Use getWidgetDivId to ensure we find the correct DOM element (prioritizes props.id)
            const childChannelId = CabbageUtils.getWidgetDivId(childProps);
            const existingChildDiv = childChannelId ? document.getElementById(childChannelId) : null;

            // Guard against malformed children (missing bounds would poison
            // positions with NaN and corrupt the CSD).
            const relativeBounds = (childProps && childProps.bounds) || { left: 0, top: 0, width: 50, height: 50 };
            if (!childProps || !childProps.bounds) {
                console.error('Cabbage: Ungrouping child with missing bounds, using defaults:', childProps);
            }

            // Calculate absolute position
            const absoluteBounds = {
                ...relativeBounds,
                left: containerWidget.props.bounds.left + relativeBounds.left,
                top: containerWidget.props.bounds.top + relativeBounds.top
            };

            if (existingChildDiv) {
                // Reuse existing DOM element - just update its properties

                // Remove the grouped-child class and add draggable class
                existingChildDiv.classList.remove('grouped-child');
                existingChildDiv.classList.add('draggable');

                // Remove the parent channel attribute
                existingChildDiv.removeAttribute('data-parent-channel');

                // Update position to absolute coordinates
                existingChildDiv.style.transform = `translate(${absoluteBounds.left}px, ${absoluteBounds.top}px)`;
                existingChildDiv.setAttribute('data-x', absoluteBounds.left);
                existingChildDiv.setAttribute('data-y', absoluteBounds.top);

                // Re-enable pointer events
                existingChildDiv.style.pointerEvents = 'auto';

                // Re-parent to MainForm (remove from container, add to form)
                mainForm.appendChild(existingChildDiv);

                // Add pointer down event listener for draggable mode
                existingChildDiv.addEventListener('pointerdown', (e) => handlePointerDown(e, existingChildDiv));
            }

            // Update the widget in the widgets array
            const topLevelProps = {
                ...childProps,
                bounds: absoluteBounds
            };
            delete topLevelProps.parentChannel;

            // Find and update the existing child widget in the widgets array
            const existingChildWidget = childChannelId ? findWidgetByElementId(childChannelId) : undefined;
            if (existingChildWidget) {
                // Update existing widget props - merge the absolute bounds and remove parentChannel
                existingChildWidget.props.bounds = absoluteBounds;
                delete existingChildWidget.props.parentChannel;

                // Minimize props for the batched CSD update
                batchedPayloads.push(minimizeForCsd(existingChildWidget.props, existingChildWidget));
            } else {
                // Insert as new widget (shouldn't normally happen, but handle it)
                await WidgetManager.insertWidget(childProps.type, topLevelProps, containerWidget.props.currentCsdFile);

                // For newly inserted widgets, minimize before sending
                const inserted = childChannelId ? findWidgetByElementId(childChannelId) : undefined;
                if (inserted) {
                    batchedPayloads.push(minimizeForCsd(inserted.props, inserted));
                }
            }

            return topLevelProps;
        });

        // Wait for all children to be processed
        await Promise.all(childrenPromises);

        // Remove the container's children array since they're now top-level
        containerWidget.props.children = [];

        // Keep the container widget but update it to have no children.
        // Send a minimal update to avoid writing default properties to the CSD.
        // This payload goes LAST in the batch so extracted children are
        // written to the top level before the container is emptied.
        const containerUpdatePayload = {
            id: containerWidget.props.id || containerDivId,
            type: containerWidget.props.type,
            children: [], // Explicitly empty the children
            channels: Array.isArray(containerWidget.props.channels)
                ? containerWidget.props.channels.map(c => ({ id: c.id }))
                : [{ id: containerDivId }]
        };
        batchedPayloads.push(JSON.stringify(containerUpdatePayload));

        postMessageToVSCode({
            command: 'updateWidgetPropsBatch',
            texts: batchedPayloads
        });


        // Clear selection
        selectedElements.forEach(element => element.classList.remove('selected'));
        selectedElements.clear();
    } catch (error) {
        reportGroupError('Ungroup', error);
    }
}

/**
 * Duplicates selected widgets
 */
async function duplicateSelectedWidgets() {
    if (selectedElements.size === 0) {
        console.warn('Cabbage: No widgets selected to duplicate');
        return;
    }

    const widgetProps = [];
    selectedElements.forEach(el => {
        const widget = widgets.find(w => w.props.id === el.id || CabbageUtils.getChannelId(w.props, 0) === el.id);
        if (widget) {
            widgetProps.push(widget.props);
        }
    });


    // Prepare widgets with unique IDs and offset positions
    // Temporarily store in clipboard to use the prepareForPaste logic
    try {
        widgetClipboard.copy(widgetProps);
        const preparedWidgets = widgetClipboard.prepareForPaste(widgets, 20, 20);

        // Load PropertyPanel for minimization
        const PP = await loadPropertyPanel();
        if (!PP) {
            console.error('Cabbage: PropertyPanel not available for duplication');
            return;
        }

        // Create each duplicated widget
        for (let i = 0; i < preparedWidgets.length; i++) {
            const widgetProps = preparedWidgets[i];
            const channelId = widgetProps.id || CabbageUtils.getChannelId(widgetProps, 0);

            try {
                // Insert the widget into the DOM and widgets array
                await WidgetManager.insertWidget(widgetProps.type, widgetProps, WidgetManager.getCurrentCsdPath());

                // Find the inserted widget instance in the widgets array
                // Since the ID might have changed, look for the most recently added widget with matching bounds
                const inserted = widgets.find(w =>
                    w.props &&
                    w.props.bounds &&
                    widgetProps.bounds &&
                    w.props.bounds.left === widgetProps.bounds.left &&
                    w.props.bounds.top === widgetProps.bounds.top &&
                    (w.props.id === channelId || CabbageUtils.getChannelId(w.props, 0) === channelId)
                );

                if (inserted) {
                    try {
                        // Use PropertyPanel's minimization logic to get only non-default props
                        let minimized = PP.minimizePropsForWidget(inserted.props, inserted);
                        minimized = PP.applyExcludes(minimized, PP.defaultExcludeKeys);

                        const payload = JSON.stringify(minimized);

                        // Send to VSCode
                        const msg = { command: 'updateWidgetProps', text: payload };
                        postMessageToVSCode(msg);
                        // Retry once shortly after to guard against ordering races
                        setTimeout(() => postMessageToVSCode(msg), 200);

                    } catch (e) {
                        console.error('Cabbage: Failed to minimize props for duplicated widget:', e);
                        // Fallback to full props if minimization fails
                        const fallback = JSON.stringify(inserted.props);
                        postMessageToVSCode({ command: 'updateWidgetProps', text: fallback });
                    }
                } else {
                    console.error('Cabbage: Could not find inserted widget instance for:', channelId);
                }
            } catch (widgetError) {
                console.error(`Cabbage: Error duplicating widget ${channelId}:`, widgetError);
                // Continue with next widget instead of crashing
            }
        }


        // Select all the newly created widgets so they can be moved as a group
        if (preparedWidgets.length > 0) {

            // Clear current selection
            selectedElements.clear();
            document.querySelectorAll('.selected').forEach(el => el.classList.remove('selected'));

            // Select all the newly duplicated widgets
            preparedWidgets.forEach(widgetProps => {
                const widgetId = widgetProps.id || CabbageUtils.getChannelId(widgetProps, 0);
                const widgetDiv = document.getElementById(widgetId);

                if (widgetDiv) {
                    widgetDiv.classList.add('selected');
                    selectedElements.add(widgetDiv);
                } else {
                    console.warn('Cabbage: Could not find duplicated widget div for selection:', widgetId);
                }
            });

        }
    } catch (error) {
        console.error('Cabbage: Error in duplicateSelectedWidgets:', error);
        console.error('Cabbage: Stack trace:', error.stack);
    }
}

/**
 * Deletes selected widgets
 */
async function deleteSelectedWidgets() {
    if (selectedElements.size === 0) {
        console.warn('Cabbage: No widgets selected to delete');
        return;
    }

    const channelsToDelete = [];
    selectedElements.forEach(el => {
        const widget = widgets.find(w => w.props.id === el.id || CabbageUtils.getChannelId(w.props, 0) === el.id);
        if (widget) {
            const channelId = CabbageUtils.getChannelId(widget.props, 0);
            channelsToDelete.push(channelId);
        }
    });


    // Send removeWidgets command to VS Code
    postMessageToVSCode({
        command: 'removeWidgets',
        channels: channelsToDelete
    });

    // Remove widgets from DOM and widgets array
    selectedElements.forEach(el => {
        const widget = widgets.find(w => w.props.id === el.id || CabbageUtils.getChannelId(w.props, 0) === el.id);
        if (widget) {
            WidgetManager.unmountWidget(widget);
            const index = widgets.indexOf(widget);
            if (index > -1) {
                widgets.splice(index, 1);
            }
        }
        el.remove();
    });

    // Clear selection
    selectedElements.clear();
}


/**
 * Aligns or distributes selected widgets based on the specified type.
 * @param {string} type - The type of alignment ('left', 'centerHorizontally', 'right', 'top', 'centerVertically', 'bottom', 'distributeHorizontally', 'distributeVertically').
 */
export async function alignSelectedWidgets(type) {
    if (selectedElements.size < 2) return;
    if ((type === 'distributeHorizontally' || type === 'distributeVertically') && selectedElements.size < 3) {
        console.warn("Cabbage: Need at least 3 widgets to distribute");
        return;
    }

    const selectedWidgets = [];
    selectedElements.forEach(el => {
        const widget = widgets.find(w => w.props.id === el.id || CabbageUtils.getChannelId(w.props, 0) === el.id);
        if (widget) selectedWidgets.push({ widget, element: el });
    });

    if (selectedWidgets.length === 0) return;

    // Calculate bounds of the selection
    let minLeft = Infinity, minTop = Infinity, maxRight = -Infinity, maxBottom = -Infinity;
    selectedWidgets.forEach(({ widget }) => {
        const b = widget.props.bounds;
        if (b.left < minLeft) minLeft = b.left;
        if (b.top < minTop) minTop = b.top;
        if (b.left + b.width > maxRight) maxRight = b.left + b.width;
        if (b.top + b.height > maxBottom) maxBottom = b.top + b.height;
    });

    const updates = [];

    if (type === 'left') {
        selectedWidgets.forEach(item => {
            if (item.widget.props.bounds.left !== minLeft) {
                item.widget.props.bounds.left = minLeft;
                updates.push(item);
            }
        });
    } else if (type === 'centerHorizontally') {
        const centerX = (minLeft + maxRight) / 2;
        selectedWidgets.forEach(item => {
            const newLeft = Math.round(centerX - item.widget.props.bounds.width / 2);
            if (item.widget.props.bounds.left !== newLeft) {
                item.widget.props.bounds.left = newLeft;
                updates.push(item);
            }
        });
    } else if (type === 'right') {
        selectedWidgets.forEach(item => {
            const newLeft = maxRight - item.widget.props.bounds.width;
            if (item.widget.props.bounds.left !== newLeft) {
                item.widget.props.bounds.left = newLeft;
                updates.push(item);
            }
        });
    } else if (type === 'top') {
        selectedWidgets.forEach(item => {
            if (item.widget.props.bounds.top !== minTop) {
                item.widget.props.bounds.top = minTop;
                updates.push(item);
            }
        });
    } else if (type === 'centerVertically') {
        const centerY = (minTop + maxBottom) / 2;
        selectedWidgets.forEach(item => {
            const newTop = Math.round(centerY - item.widget.props.bounds.height / 2);
            if (item.widget.props.bounds.top !== newTop) {
                item.widget.props.bounds.top = newTop;
                updates.push(item);
            }
        });
    } else if (type === 'bottom') {
        selectedWidgets.forEach(item => {
            const newTop = maxBottom - item.widget.props.bounds.height;
            if (item.widget.props.bounds.top !== newTop) {
                item.widget.props.bounds.top = newTop;
                updates.push(item);
            }
        });
    } else if (type === 'distributeHorizontally') {
        // Sort by left position
        selectedWidgets.sort((a, b) => a.widget.props.bounds.left - b.widget.props.bounds.left);

        const totalSpan = maxRight - minLeft;
        const totalWidgetWidth = selectedWidgets.reduce((sum, item) => sum + item.widget.props.bounds.width, 0);
        const totalGap = totalSpan - totalWidgetWidth;
        const gap = totalGap / (selectedWidgets.length - 1);

        let currentLeft = minLeft;
        selectedWidgets.forEach((item, index) => {
            if (index === 0) {
                currentLeft += item.widget.props.bounds.width + gap;
                return;
            }
            // Skip last one to avoid rounding errors moving it slightly
            if (index === selectedWidgets.length - 1) return;

            if (Math.abs(item.widget.props.bounds.left - currentLeft) > 0.1) {
                item.widget.props.bounds.left = currentLeft;
                updates.push(item);
            }
            currentLeft += item.widget.props.bounds.width + gap;
        });
    } else if (type === 'distributeVertically') {
        // Sort by top position
        selectedWidgets.sort((a, b) => a.widget.props.bounds.top - b.widget.props.bounds.top);

        const totalSpan = maxBottom - minTop;
        const totalWidgetHeight = selectedWidgets.reduce((sum, item) => sum + item.widget.props.bounds.height, 0);
        const totalGap = totalSpan - totalWidgetHeight;
        const gap = totalGap / (selectedWidgets.length - 1);

        let currentTop = minTop;
        selectedWidgets.forEach((item, index) => {
            if (index === 0) {
                currentTop += item.widget.props.bounds.height + gap;
                return;
            }
            if (index === selectedWidgets.length - 1) return;

            if (Math.abs(item.widget.props.bounds.top - currentTop) > 0.1) {
                item.widget.props.bounds.top = currentTop;
                updates.push(item);
            }
            currentTop += item.widget.props.bounds.height + gap;
        });
    }

    // Load PropertyPanel for minimization
    const PP = await loadPropertyPanel();
    if (!PP) {
        console.error('Cabbage: PropertyPanel not available for alignment');
        return;
    }

    // Apply updates
    for (const item of updates) {
        // Update DOM
        item.element.style.transform = `translate(${item.widget.props.bounds.left}px, ${item.widget.props.bounds.top}px)`;
        item.element.setAttribute('data-x', item.widget.props.bounds.left);
        item.element.setAttribute('data-y', item.widget.props.bounds.top);

        // Minimize props before sending to VS Code
        try {
            let minimized = PP.minimizePropsForWidget(item.widget.props, item.widget);
            minimized = PP.applyExcludes(minimized, PP.defaultExcludeKeys);

            const payload = JSON.stringify(minimized);

            postMessageToVSCode({
                command: 'updateWidgetProps',
                text: payload
            });
        } catch (e) {
            console.error('Cabbage: Failed to minimize props for aligned widget:', e);
            // Fallback to full props if minimization fails
            postMessageToVSCode({
                command: 'updateWidgetProps',
                text: JSON.stringify(item.widget.props)
            });
        }
    }

}

/**
 * Sets up the form's context menu and various event handlers to handle widget grouping, 
 * dragging, and selection of multiple widgets.
 */
export function setupFormHandlers() {
    let lastClickTime = 0; // Variable to store the last click time
    const doubleClickThreshold = 300; // Time in milliseconds to consider as a double click
    // DOM id of the widget targeted by the most recent right-click, so
    // "Add to Custom Kit" can operate on that widget specifically.
    let contextWidgetId = '';

    // Create a dynamic context menu for grouping and ungrouping widgets
    const groupContextMenu = document.createElement("div");
    groupContextMenu.id = "dynamicContextMenu";
    groupContextMenu.className = "wrapper"; // Use wrapper class for styling
    groupContextMenu.style.position = "fixed";
    groupContextMenu.style.visibility = "hidden";
    groupContextMenu.style.zIndex = 10001; // Higher than other elements
    groupContextMenu.style.minWidth = "160px";
    groupContextMenu.style.display = "flex";
    groupContextMenu.style.flexDirection = "column";

    // Create content container to match CSS selectors (.content .menuItem)
    const contentContainer = document.createElement("div");
    contentContainer.className = "content";
    contentContainer.style.padding = "5px"; // Add some padding similar to .menu
    groupContextMenu.appendChild(contentContainer);

    // Helper to create menu options
    const createMenuOption = (text, onClick) => {
        const opt = document.createElement("div");
        opt.className = "menuItem"; // Use menuItem class

        const span = document.createElement("span");
        span.innerText = text;
        opt.appendChild(span);

        opt.addEventListener("click", (e) => {
            e.stopPropagation();
            groupContextMenu.style.visibility = "hidden";
            onClick();
        });
        return opt;
    };

    const createSeparator = () => {
        const sep = document.createElement("div");
        sep.style.height = "1px";
        sep.style.backgroundColor = "#e0e0e0";
        sep.style.margin = "4px 0";
        return sep;
    };

    /**
     * Sends the right-clicked (or singly selected) widget's customised props to
     * the extension, which packages them into a widget-kit preset.
     * @param {string} widgetId DOM id of the right-clicked widget, if known
     */
    const addWidgetToCustomKit = async (widgetId) => {
        let targetId = widgetId;
        if (!targetId && selectedElements.size === 1) {
            targetId = Array.from(selectedElements)[0].id;
        }
        const widget = findWidgetByElementId(targetId);
        if (!widget || !widget.props) {
            console.warn('Cabbage: Add to Custom Kit - no widget selected');
            return;
        }

        // Strip runtime/internal fields before handing the props to the
        // extension; per-instance values are removed again when the preset is
        // generated.
        const props = CabbageUtils.sanitizeForEditor(widget);
        const type = widget.props.type || (props && props.type) || '';
        if (!type) {
            console.warn('Cabbage: Add to Custom Kit - widget has no type');
            return;
        }

        postMessageToVSCode({
            command: 'addToCustomKit',
            text: JSON.stringify({ type, props })
        });
    };

    // Group/Ungroup Options
    const groupOption = createMenuOption("Group", async () => {
        await groupSelectedWidgets();
    });

    const unGroupOption = createMenuOption("Ungroup", async () => {
        await ungroupSelectedWidgets();
    });

    // Align Options
    const alignLeftOption = createMenuOption("Align Left", () => alignSelectedWidgets('left'));
    const alignCenterHorizontallyOption = createMenuOption("Align Center Horizontally", () => alignSelectedWidgets('centerHorizontally'));
    const alignRightOption = createMenuOption("Align Right", () => alignSelectedWidgets('right'));
    const alignTopOption = createMenuOption("Align Top", () => alignSelectedWidgets('top'));
    const alignCenterVerticallyOption = createMenuOption("Align Center Vertically", () => alignSelectedWidgets('centerVertically'));
    const alignBottomOption = createMenuOption("Align Bottom", () => alignSelectedWidgets('bottom'));

    // Distribute Options
    const distributeHorizontallyOption = createMenuOption("Distribute Horizontally", () => alignSelectedWidgets('distributeHorizontally'));
    const distributeVerticallyOption = createMenuOption("Distribute Vertically", () => alignSelectedWidgets('distributeVertically'));

    // Duplicate Option
    const duplicateOption = createMenuOption("Duplicate", async () => await duplicateSelectedWidgets());

    // Add to Custom Kit Option (single built-in widget)
    const addToKitOption = createMenuOption("Add to Custom Kit…", async () => await addWidgetToCustomKit(contextWidgetId));

    // Delete Option
    const deleteOption = createMenuOption("Delete", async () => await deleteSelectedWidgets());

    // Append menu options to the content container
    contentContainer.appendChild(duplicateOption);
    contentContainer.appendChild(addToKitOption);
    contentContainer.appendChild(createSeparator());
    contentContainer.appendChild(deleteOption);
    contentContainer.appendChild(groupOption);
    contentContainer.appendChild(unGroupOption);
    contentContainer.appendChild(createSeparator());
    contentContainer.appendChild(alignLeftOption);
    contentContainer.appendChild(alignCenterHorizontallyOption);
    contentContainer.appendChild(alignRightOption);
    contentContainer.appendChild(alignTopOption);
    contentContainer.appendChild(alignCenterVerticallyOption);
    contentContainer.appendChild(alignBottomOption);
    contentContainer.appendChild(createSeparator());
    contentContainer.appendChild(distributeHorizontallyOption);
    contentContainer.appendChild(distributeVerticallyOption);



    // Append context menu to the document body
    document.body.appendChild(groupContextMenu);

    // Reference to the main context menu and the form element
    const contextMenu = document.querySelector(".wrapper");
    const form = document.getElementById('MainForm');

    // Ensure contextMenu also uses fixed positioning
    if (contextMenu) {
        contextMenu.style.position = "fixed";
    }


    // Add a global listener to see what's actually receiving events
    document.addEventListener("click", (e) => {
    });

    document.addEventListener("contextmenu", (e) => {
    });

    // Setup event handler for right-click context menu in the form
    if (typeof acquireVsCodeApi === 'function') {
        let mouseDownPosition = {};

        if (form && contextMenu) {
            // Test if form is receiving any events at all
            form.addEventListener("click", (e) => {
            });

            form.addEventListener("contextmenu", async (e) => {
                e.preventDefault(); // Prevent default context menu
                e.stopImmediatePropagation();
                e.stopPropagation();

                // If we're in play/performance mode, don't show any editing menus
                if (cabbageMode === 'play') {
                    // Ensure menus are hidden
                    try { contextMenu.style.visibility = 'hidden'; } catch (ex) { }
                    try { groupContextMenu.style.visibility = 'hidden'; } catch (ex) { }
                    return;
                }

                // Get LeftPanel position for correct context menu placement
                const leftPanel = document.getElementById('LeftPanel');
                const panelRect = leftPanel ? leftPanel.getBoundingClientRect() : { left: 0, top: 0 };
                console.log('Cabbage: Context menu positioning debug:', {
                    clientX: e.clientX,
                    clientY: e.clientY,
                    pageX: e.pageX,
                    pageY: e.pageY,
                    panelTop: panelRect.top,
                    panelLeft: panelRect.left,
                    scrollY: window.scrollY,
                    scrollX: window.scrollX,
                    targetElement: e.target.tagName,
                    currentTargetElement: e.currentTarget ? e.currentTarget.id : 'none'
                });

                // For fixed positioning, use clientX/Y directly
                // These are always relative to the viewport, regardless of transforms
                let x = e.clientX, y = e.clientY,
                    winWidth = window.innerWidth,
                    winHeight = window.innerHeight,
                    cmWidth = contextMenu.offsetWidth,
                    cmHeight = contextMenu.offsetHeight;


                // Smart overflow protection: flip menu position if it would extend off-screen
                // For X: if menu would go off right edge, shift it left
                if (x + cmWidth > winWidth) {
                    x = winWidth - cmWidth - 5;
                }

                // For Y: if menu would go off bottom edge, position it ABOVE the cursor
                if (y + cmHeight > winHeight) {
                    y = Math.max(5, y - cmHeight); // Show above cursor, but not above viewport
                }


                contextMenu.style.left = `${x}px`;
                contextMenu.style.top = `${y}px`;
                //set menu width
                contextMenu.style.width = '200px'; // Or any desired width

                // Calculate and display the group context menu
                // First, make it visible off-screen to measure dimensions
                groupContextMenu.style.visibility = "hidden";
                groupContextMenu.style.display = "flex";

                // We need to temporarily show it to measure it. 
                // Since it's visibility:hidden, it won't be seen but will have dimensions.
                // However, we need to ensure it's not constrained by previous left/top if they were set.
                groupContextMenu.style.left = "0px";
                groupContextMenu.style.top = "0px";

                const menuWidth = groupContextMenu.offsetWidth || 200; // Fallback
                const menuHeight = groupContextMenu.offsetHeight || 300; // Fallback

                x = e.clientX;
                y = e.clientY;

                // Adjust if going off-screen
                if (x + menuWidth > winWidth) {
                    x = winWidth - menuWidth - 5;
                }

                if (y + menuHeight > winHeight) {
                    y = winHeight - menuHeight - 5;
                }

                groupContextMenu.style.left = `${x}px`;
                groupContextMenu.style.top = `${y}px`;

                // Store FORM coordinates (accounting for zoom/pan) for widget insertion
                const formCoords = screenToFormCoordinates(e.clientX, e.clientY);
                mouseDownPosition = { x: formCoords.x, y: formCoords.y };
                // Mirror to a global so late-bound menu items (added by
                // WidgetManager.refreshWidgetMenu after custom widgets load)
                // insert at the same right-click position.
                try { window.__cabbageInsertPosition = mouseDownPosition; } catch (_) { }

                // Show appropriate menu based on mode and selection
                // Check if the right-click is on the form background (not on a widget)
                // Walk up the DOM tree to see if we hit a widget before hitting the form
                let isWidgetClick = false;
                let element = e.target;

                try {
                    // Safety: limit iterations to prevent infinite loop
                    let iterations = 0;
                    const maxIterations = 20;

                    while (element && element !== form && iterations < maxIterations) {
                        iterations++;

                        // Check if this element is a widget (has widget classes)
                        if (element.classList && (
                            element.classList.contains('draggable') ||
                            element.classList.contains('nonDraggable') ||
                            element.classList.contains('grouped-child') ||
                            element.classList.contains('resizeOnly')
                        )) {
                            isWidgetClick = true;
                            break;
                        }

                        // Move to parent (handle both HTML and SVG elements)
                        const nextElement = element.parentElement || element.parentNode;
                        element = nextElement;
                    }

                } catch (error) {
                    console.error("Cabbage: Error in DOM traversal:", error);
                }

                // Remember which widget was right-clicked so "Add to Custom Kit"
                // targets it even if the selection contains other widgets.
                contextWidgetId = (isWidgetClick && element && element.id) ? element.id : '';


                if (cabbageMode === 'draggable') {
                    if (selectedElements.size > 0) {
                        // Update menu options based on selection
                        const canGroup = selectedElements.size > 1;
                        const hasGroupableWidgets = Array.from(selectedElements).some(el => {
                            const widget = findWidgetByElementId(el.id);
                            return widget && !widget.props.parentChannel; // Only top-level widgets can be grouped
                        });

                        const canUngroup = selectedElements.size === 1 && Array.from(selectedElements).some(el => {
                            const widget = findWidgetByElementId(el.id);
                            return widget && widget.props.children && widget.props.children.length > 0 &&
                                (widget.props.type === "groupBox" || widget.props.type === "image");
                        });

                        // Enable/Disable Group/Ungroup
                        const setOptionState = (opt, enabled) => {
                            const isDark = document.body.classList.contains('vscode-dark');
                            if (isDark) {
                                opt.style.color = enabled ? "#999" : "#000";
                            } else {
                                opt.style.color = enabled ? "#000" : "#999";
                            }
                            opt.style.cursor = enabled ? "pointer" : "not-allowed";
                            opt.style.pointerEvents = enabled ? "auto" : "none";
                        };

                        setOptionState(groupOption, canGroup && hasGroupableWidgets);
                        setOptionState(unGroupOption, canUngroup);

                        // Enable/Disable Align Options
                        const canAlign = selectedElements.size >= 2;
                        const canDistribute = selectedElements.size >= 3;

                        [alignLeftOption, alignCenterHorizontallyOption, alignRightOption, alignTopOption, alignCenterVerticallyOption, alignBottomOption].forEach(opt => setOptionState(opt, canAlign));
                        [distributeHorizontallyOption, distributeVerticallyOption].forEach(opt => setOptionState(opt, canDistribute));

                        // Enable/Disable Duplicate
                        const canDuplicate = selectedElements.size > 0;
                        setOptionState(duplicateOption, canDuplicate);

                        // Enable "Add to Custom Kit" for a single widget (the
                        // right-clicked one, or the only selected widget).
                        const kitTargetId = contextWidgetId
                            || (selectedElements.size === 1 ? Array.from(selectedElements)[0].id : '');
                        const canAddToKit = !!kitTargetId && !!findWidgetByElementId(kitTargetId)?.props;
                        setOptionState(addToKitOption, canAddToKit);

                        // Enable/Disable Delete
                        const canDelete = selectedElements.size > 0;
                        setOptionState(deleteOption, canDelete);

                        groupContextMenu.style.visibility = "visible";
                    } else {
                        contextMenu.style.visibility = "visible";
                    }
                } else {
                    // Do not show insertion or group menus when not in draggable/edit mode
                    try { contextMenu.style.visibility = 'hidden'; } catch (_) { }
                    try { groupContextMenu.style.visibility = 'hidden'; } catch (_) { }
                }

                // Wait for PropertyPanel to be loaded before using it
                if (PropertyPanel && cabbageMode === 'draggable') {
                    try {
                        const PP = await loadPropertyPanel();
                        if (PP && typeof PP.updatePanel === 'function') {
                            await PP.updatePanel(vscode, {
                                eventType: "click",
                                name: CabbageUtils.findValidId(e),
                                bounds: {}
                            }, widgets);
                        } else {
                            console.error("PropertyPanel.updatePanel is not available");
                        }
                    } catch (error) {
                        console.error("Error while using PropertyPanel:", error);
                    }
                }
            });

            // Add event listeners for menu items to insert new widgets when clicked
            let menuItems = document.getElementsByTagName('*');
            for (let i = 0; i < menuItems.length; i++) {
                if (menuItems[i].getAttribute('class') === 'menuItem') {
                    menuItems[i].addEventListener("pointerdown", async (e) => {
                        e.stopImmediatePropagation();
                        e.stopPropagation();

                        // Only handle widget insertion menu items (from contextMenu), not action menu items (from groupContextMenu)
                        // Check if this menu item is a child of the widget insertion menu
                        let parent = e.target.closest('.wrapper');
                        if (parent && parent.id === 'dynamicContextMenu') {
                            // This is an action menu item (Duplicate, Group, etc.), not a widget insertion
                            return;
                        }

                        // Only allow inserting widgets while in draggable/edit mode
                        if (cabbageMode !== 'draggable') {
                            console.warn('Cabbage: Insert widget prevented when not in draggable mode');
                            return;
                        }

                        const type = e.target.innerHTML.replace(/(\<([^\>]+)\>)/ig, ''); // Clean up HTML
                        console.warn("Cabbage: Adding widget of type:", type);
                        contextMenu.style.visibility = "hidden";

                        // Insert new widget and update the editor
                        const uniqueId = CabbageUtils.getUniqueId(type, widgets);
                        // Only assign channel ID, not widget.id (avoid redundancy when they match)
                        let insertProps = { channels: [{ id: uniqueId }], top: mouseDownPosition.y - 20, left: mouseDownPosition.x - 20 };
                        // Candidate ids used below to locate the inserted instance
                        let candidateIds = [uniqueId];
                        if (type === 'xyPad') {
                            // xyPad is a two-channel widget (X on channels[0],
                            // Y on channels[1]). Derive both channel ids from
                            // the unique base id and verify against every
                            // existing channel id so the pair can't collide.
                            const isChannelTaken = (id) => widgets.some(w => w.props && Array.isArray(w.props.channels) && w.props.channels.some(c => c && c.id === id));
                            let base = uniqueId;
                            let counter = 0;
                            while (isChannelTaken(`${base}x`) || isChannelTaken(`${base}y`)) {
                                counter += 1;
                                base = `${uniqueId}${counter}`;
                            }
                            candidateIds = [`${base}x`, `${base}y`];
                            // Clone the per-axis default ranges from the widget type
                            // so live props (and the backend) start from xyPad
                            // defaults rather than generic fills.
                            const xyPadDefaults = await WidgetManager.createWidget('xyPad');
                            const defaultRanges = (xyPadDefaults && Array.isArray(xyPadDefaults.props.channels))
                                ? xyPadDefaults.props.channels.map(c => JSON.parse(JSON.stringify((c && c.range) || {})))
                                : [{}, {}];
                            insertProps = {
                                channels: [
                                    { id: candidateIds[0], event: 'mouseDragX', range: defaultRanges[0] || {} },
                                    { id: candidateIds[1], event: 'mouseDragY', range: defaultRanges[1] || {} }
                                ],
                                top: mouseDownPosition.y - 20,
                                left: mouseDownPosition.x - 20
                            };
                        }
                        await WidgetManager.insertWidget(type, insertProps, WidgetManager.getCurrentCsdPath());
                        // insertWidget pushes the widget instance into the shared
                        // `widgets` array. Locate the instance so we can access
                        // `originalProps`. Fall back to the inserted props if
                        // originalProps isn't available.
                        const inserted = widgets.find(w => w.props && (candidateIds.includes(w.props.id) || (Array.isArray(w.props.channels) && w.props.channels.some(c => c && candidateIds.includes(c.id)))));
                        console.warn("Cabbage: Form handlers - Inserted widget:", inserted || uniqueId);
                        if (inserted) {
                            // When a widget is first inserted we want to send the
                            // complete merged props so the extension can persist
                            // all identifying fields (type, channels, etc.). The
                            // `originalProps` value may have been minimized and
                            // omit defaults, producing a payload with only the id.
                            // Prefer the minimized originalProps but ensure minimal
                            // identity fields are present so the extension can
                            // properly merge the update into the document.
                            const src = inserted.originalProps || inserted.props || {};
                            const payload = JSON.parse(JSON.stringify(src));
                            if (inserted.props) {
                                if (!payload.id && inserted.props.id) payload.id = inserted.props.id;
                                if (!payload.type && inserted.props.type) payload.type = inserted.props.type;
                                if ((!payload.channels || payload.channels.length === 0) && Array.isArray(inserted.props.channels) && inserted.props.channels.length > 0) {
                                    payload.channels = inserted.props.channels.map(c => ({ id: c.id }));
                                }
                            }
                            const msg = { command: 'updateWidgetProps', text: JSON.stringify(payload) };
                            postMessageToVSCode(msg);
                            // NOTE: no retry post here. A delayed duplicate re-posts
                            // stale identity and resurrects renamed widgets — ordering
                            // is now guaranteed by the extension (oldId updates flush
                            // pending posts and apply immediately, in wire order).
                        } else {
                            console.error("Cabbage: Unable to find inserted widget instance in widgets[] - cannot send update to VS Code");
                        }
                    });
                }
            }
        } else {
            console.error("MainForm or contextMenu not found");
        }
    }

    // Handle selection, dragging, and group interactions
    if (form) {
        let isSelecting = false;
        let isDragging = false;
        let selectionBox;
        let startX, startY;
        let offsetX = 0;
        let offsetY = 0;

        form.addEventListener('dblclick', async (event) => {
            console.error("Cabbage: Double click event", event);
        });

        // Event listener for pointer down events on the form
        form.addEventListener('pointerdown', async (event) => {

            const currentTime = Date.now(); // Get the current time
            // Check if the time since the last click is within the double-click threshold
            if (currentTime - lastClickTime <= doubleClickThreshold) {
                console.error("Cabbage: Double click detected", event);
                postMessageToVSCode({
                    command: 'jumpToWidget',
                    text: CabbageUtils.findValidId(event)
                });
            } else {
                // Handle single click logic here

                if (event.button !== 0 || cabbageMode !== 'draggable') { return; }; // Ignore right clicks

                // Hide context menus when clicking
                contextMenu.style.visibility = "hidden";
                groupContextMenu.style.visibility = "hidden";

                const clickedElement = event.target;
                // Only invert color for SVG elements that have a fill attribute
                const fillColor = clickedElement.getAttribute ? clickedElement.getAttribute('fill') : null;
                const selectionColour = fillColor ? CabbageColours.invertColor(fillColor) : '#4a90e2';
                const formRect = form.getBoundingClientRect();
                offsetX = formRect.left;
                offsetY = formRect.top;

                // Selection logic for multi-select using Shift key (drag-to-select)
                // Cmd/Meta is used for toggling individual widget selection
                if (event.shiftKey && !event.metaKey && !event.ctrlKey) {
                    // Start drag-to-select - works anywhere on the form
                    isSelecting = true;
                    startX = event.clientX - offsetX;
                    startY = event.clientY - offsetY;

                    // Create and style selection box
                    selectionBox = document.createElement('div');
                    selectionBox.style.position = 'absolute';
                    selectionBox.style.border = '1px dashed #000';
                    selectionBox.style.borderColor = `${selectionColour}`;
                    selectionBox.style.backgroundColor = `${CabbageColours.adjustAlpha(selectionColour, .4)}`;
                    selectionBox.style.zIndex = 9999;

                    selectionBox.style.left = `${startX}px`;
                    selectionBox.style.top = `${startY}px`;
                    form.appendChild(selectionBox);
                } else if ((clickedElement.classList.contains('draggable') || clickedElement.classList.contains('nonDraggable')) && event.target.id !== "MainForm") {
                    // Handle individual widget selection and toggling
                    // Cmd/Meta key: toggle widget in/out of selection (multi-select)
                    // No modifier: exclusive selection (replace existing selection)
                    if (event.metaKey || event.ctrlKey) {
                        // Toggle this widget in the current selection
                        clickedElement.classList.toggle('selected');
                        if (clickedElement.classList.contains('selected')) {
                            selectedElements.add(clickedElement);
                        } else {
                            selectedElements.delete(clickedElement);
                        }
                    } else if (!event.shiftKey) {
                        // Exclusive selection (clear others unless already selected)
                        if (!selectedElements.has(clickedElement)) {
                            selectedElements.forEach(element => element.classList.remove('selected'));
                            selectedElements.clear();
                            selectedElements.add(clickedElement);
                        }
                        clickedElement.classList.add('selected');
                    }
                }

                // Deselect all if clicking on the form background (not on a widget)
                let clickedOnWidget = false;
                let element = event.target;
                let iterations = 0;
                const maxIterations = 20;

                while (element && element !== form && iterations < maxIterations) {
                    iterations++;
                    if (element.classList && (
                        element.classList.contains('draggable') ||
                        element.classList.contains('nonDraggable') ||
                        element.classList.contains('grouped-child') ||
                        element.classList.contains('resizeOnly')
                    )) {
                        clickedOnWidget = true;
                        break;
                    }
                    element = element.parentElement || element.parentNode;
                }

                if (!clickedOnWidget) {
                    selectedElements.forEach(element => element.classList.remove('selected'));
                    selectedElements.clear();
                }

                // Update PropertyPanel (but not during shift-drag selection or cmd-toggle)
                if (!event.shiftKey && !event.metaKey && !event.ctrlKey && cabbageMode === 'draggable') {
                    try {
                        const PP = await loadPropertyPanel();
                        if (PP && typeof PP.updatePanel === 'function') {
                            let targetId = CabbageUtils.findValidId(event);

                            // If no valid ID found (e.g. clicking on form background) and we are not on a widget, 
                            // default to MainForm so the property panel shows form properties instead of hiding.
                            if (!targetId && !clickedOnWidget) {
                                targetId = "MainForm";
                            }

                            await PP.updatePanel(vscode, {
                                eventType: "click",
                                name: targetId,
                                bounds: {}
                            }, widgets);
                        } else {
                            console.error("PropertyPanel.updatePanel is not available");
                        }
                    } catch (error) {
                        console.error("Error while using PropertyPanel:", error);
                    }
                }
            }
            lastClickTime = currentTime;
        }, { capture: true });

        // Handles pointer movement for selection and dragging
        document.addEventListener('pointermove', (event) => {
            if (isSelecting) {
                const currentX = event.clientX - offsetX;
                const currentY = event.clientY - offsetY;

                // Adjust selection box size dynamically
                selectionBox.style.width = `${Math.abs(currentX - startX)}px`;
                selectionBox.style.height = `${Math.abs(currentY - startY)}px`;
                selectionBox.style.left = `${Math.min(currentX, startX)}px`;
                selectionBox.style.top = `${Math.min(currentY, startY)}px`;
            }

            // Handle dragging logic if dragging is active
            if (isDragging && selectionBox) {
                const currentX = event.clientX;
                const currentY = event.clientY;

                const boxWidth = selectionBox.offsetWidth;
                const boxHeight = selectionBox.offsetHeight;

                const parentWidth = form.offsetWidth;
                const parentHeight = form.offsetHeight;

                const maxX = parentWidth - boxWidth;
                const maxY = parentHeight - boxHeight;

                let newLeft = currentX - offsetX;
                let newTop = currentY - offsetY;

                // Ensure the dragged box stays within form boundaries
                newLeft = Math.max(0, Math.min(maxX, newLeft));
                newTop = Math.max(0, Math.min(maxY, newTop));

                selectionBox.style.left = `${newLeft}px`;
                selectionBox.style.top = `${newTop}px`;
            }
        });

        // Handles pointer release (end of dragging or selection)
        document.addEventListener('pointerup', (event) => {
            if (isSelecting) {
                const rect = selectionBox.getBoundingClientRect();
                const elements = form.querySelectorAll('.draggable, .nonDraggable');

                // Select widgets that fall within the selection box
                elements.forEach((element) => {
                    const elementRect = element.getBoundingClientRect();
                    if (elementRect.right >= rect.left &&
                        elementRect.left <= rect.right &&
                        elementRect.bottom >= rect.top &&
                        elementRect.top <= rect.bottom) {
                        element.classList.add('selected');
                        selectedElements.add(element);
                    }
                });

                // Remove selection box from the form
                form.removeChild(selectionBox);
                isSelecting = false;
            }

            isDragging = false;
        });

        // Handle dragging of the selection box
        if (selectionBox) {
            selectionBox.addEventListener('pointerdown', (event) => {
                isDragging = true;
                offsetX = event.clientX - selectionBox.getBoundingClientRect().left;
                offsetY = event.clientY - selectionBox.getBoundingClientRect().top;
                event.stopPropagation(); // Prevent event from affecting other elements
            });
        }
    }
}
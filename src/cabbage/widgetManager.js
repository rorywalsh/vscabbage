// MIT License
// Copyright (c) 2024 rory Walsh
// See the LICENSE file for details.

// Import necessary modules and utilities
import { widgetConstructors, getBuiltinWidgetTypes, getCustomWidgetTypes, getCustomWidgetCategories, getActiveKitExtraWidgetTypes, getActiveWidgetKitName } from "./widgetTypes.js";
import { CabbageUtils, CabbageColours } from "../cabbage/utils.js";
import { vscode, setVSCode, cabbageMode, widgets } from "../cabbage/sharedState.js";
import { handlePointerDown, setupFormHandlers } from "../cabbage/eventHandlers.js";
import { Cabbage } from "../cabbage/cabbage.js";
import { handleRadioGroup } from "./radioGroup.js";
import { PropertyPanel } from "../propertyPanel.js";
import { stripLockedStyleProps } from "./kitStyle.js";

/**
 * WidgetManager class handles the creation, insertion, and management of widgets.
 */
export class WidgetManager {
    static currentCsdPath = '';

    /**
     * Map to track pending widget insertions to prevent race conditions.
     * Key: widget ID, Value: Promise that resolves when insertion is complete.
     */
    static pendingWidgets = new Map();

    /**
     * Per-parent promise chains so rapid child-list updates (for example a
     * Csound loop creating many widgets under one container) are reconciled
     * serially rather than racing DOM insertion.
     */
    static childReconcileQueues = new Map();

    /**
     * Deep equal function to compare objects.
     */
    static deepEqual(obj1, obj2) {
        if (obj1 === obj2) return true;
        if (obj1 == null || obj2 == null) return obj1 === obj2;
        if (typeof obj1 !== typeof obj2) return false;
        if (typeof obj1 !== 'object') return obj1 === obj2;
        if (Array.isArray(obj1) !== Array.isArray(obj2)) return false;
        if (Array.isArray(obj1)) {
            if (obj1.length !== obj2.length) return false;
            for (let i = 0; i < obj1.length; i++) {
                if (!this.deepEqual(obj1[i], obj2[i])) return false;
            }
            return true;
        }
        const keys1 = Object.keys(obj1);
        const keys2 = Object.keys(obj2);
        if (keys1.length !== keys2.length) return false;
        for (const key of keys1) {
            if (!keys2.includes(key)) return false;
            if (!this.deepEqual(obj1[key], obj2[key])) return false;
        }
        return true;
    }

    /**
     * @returns {string} - The current CSD path.
     */
    static getCurrentCsdPath() {
        return WidgetManager.currentCsdPath;
    }

    /**
     * Deep merge function to merge nested objects properly.
     *
     * When `changes` is supplied, the merge records changed top-level props in
     * `changes.props` and changed channel values in `changes.values`. Arrays are
     * compared by value, not identity, so a fresh JSON array that carries the
     * same data is not reported as a change.
     *
     * @param {object} target - The target object to merge into.
     * @param {object} source - The source object to merge from.
     * @param {{props: Set<string>, values: Set<string|number>}} [changes] - Optional change collector.
     * @param {string} [topKey] - Internal: top-level key being merged.
     * @param {Array<string>} [channelNames] - Declared channel names for value reporting.
     */
    static deepMerge(target, source, changes = null, topKey = null, channelNames = null) {
        const record = (key) => {
            if (changes) {
                changes.props.add(key);
            }
        };

        for (const key in source) {
            if (source.hasOwnProperty(key)) {
                const currentTop = topKey || key;
                const incoming = source[key];

                if (Array.isArray(incoming)) {
                    const existing = target[key];
                    if (Array.isArray(existing) && this.deepEqual(existing, incoming)) {
                        continue;
                    }

                    if (key === 'channels' && changes && Array.isArray(existing)) {
                        const length = Math.max(existing.length, incoming.length);
                        for (let i = 0; i < length; i++) {
                            const oldValue = existing[i]?.range?.value;
                            const newValue = incoming[i]?.range?.value;
                            if (!Object.is(oldValue, newValue)) {
                                changes.values.add(channelNames?.[i] ?? i);
                            }
                        }
                    }

                    target[key] = incoming;
                    record(currentTop);
                    continue;
                }

                if (incoming && typeof incoming === 'object') {
                    // If the property doesn't exist in target, create it
                    if (!target[key] || typeof target[key] !== 'object') {
                        target[key] = {};
                        record(currentTop);
                    }
                    // Recursively merge nested objects
                    this.deepMerge(target[key], incoming, changes, currentTop, channelNames);
                } else if (incoming !== undefined && !Object.is(target[key], incoming)) {
                    // For primitive values or null, assign only when it actually changed.
                    target[key] = incoming;
                    record(currentTop);
                }
            }
        }
    }

    /**
     * Dynamically creates a widget based on the provided type.
     * @param {string} type - The type of the widget to create.
     * @returns {Promise<object|null>} - The created widget object or null if the type is invalid.
     */
    static async createWidget(type) {
        try {
            const WidgetClass = await widgetConstructors[type];
            const widget = new WidgetClass();
            const ownProps = widget.props || WidgetClass.initialProps || {};
            // Fill common props, force `type`, and install the reactive proxy.
            // Widgets only declare their own props in static initialProps.
            widget.props = CabbageUtils.createWidgetProps(widget, type, ownProps);
            if (!widget.channelNames) {
                widget.channelNames = (WidgetClass.initialProps?.channels || widget.props.channels || [])
                    .map((channel) => channel && channel.id)
                    .filter(Boolean);
            }
            return widget;
        } catch (error) {
            console.error("Unknown widget type: " + type, error);
            console.trace();
            return null;
        }
    }

    /**
     * Runs a widget's optional unmount() hook exactly once.
     *
     * Widgets are mounted once and then discarded. unmount() is only for
     * resources that outlive the widget's own DOM subtree: document/window
     * listeners, timers, observers, animation frames, etc.
     *
     * @param {object} widget
     */
    static unmountWidget(widget) {
        if (!widget || widget._cabbageUnmounted) {
            return;
        }
        widget._cabbageUnmounted = true;
        if (typeof widget.unmount === 'function') {
            try {
                widget.unmount();
            } catch (e) {
                console.error('Cabbage: widget.unmount() threw', e);
            }
        }
    }

    /**
     * Unmounts every widget in the global widget registry.
     * Call this before clearing the DOM during a rebuild.
     */
    static unmountAllWidgets() {
        widgets.forEach((widget) => WidgetManager.unmountWidget(widget));
    }

    /**
     * Inserts a new widget into the form. This function is called when loading/saving a file 
     * or when adding widgets via right-click in the editor.
     * @param {string} type - The type of widget to insert.
     * @param {object} props - The properties to assign to the widget.
     * @returns {string} - The currentCsdFile if it is known.
     */
    static async insertWidget(type, props, currentCsdFile) {
        // console.trace("Inserting widget of type:", type, 'CurrentCsdFile', props.currentCsdFile);
        const widgetDiv = document.createElement('div');
        // Widget ID takes precedence over channel ID
        const widgetId = props.id
            || (Array.isArray(props?.channels) && props.channels.length > 0 ? props.channels[0].id : null)
            || (typeof props.channel === 'object' && props.channel !== null ? (props.channel.id || props.channel.x) : props.channel);
        widgetDiv.id = widgetId;

        const widget = await WidgetManager.createWidget(type);
        if (!widget) {
            console.error("Failed to create widget of type:", type);
            return;
        }

        // Acquire the shared VS Code API once, before mount(), so widgets can
        // use this.vscode in every lifecycle hook.
        if (typeof acquireVsCodeApi === 'function' && !vscode) {
            setVSCode(acquireVsCodeApi());
        }

        // Attach the instance to the div so future updates can find it, and
        // expose the wrapper to the widget before any lifecycle hook runs.
        // Widgets need this.widgetDiv in mount()/render(), which run during
        // insertion (and in edit mode, where listeners are never attached).
        widgetDiv.cabbageInstance = widget;
        widget.widgetDiv = widgetDiv;
        if (vscode && !widget.vscode) {
            widget.vscode = vscode;
        }


        // Assign class based on widget type and mode (draggable/non-draggable)
        widgetDiv.className = (type === "form") ? "resizeOnly" : (props.parentChannel ? "grouped-child" : cabbageMode);

        // Set up event listeners for draggable mode (skip for child widgets)
        if (cabbageMode === 'draggable' && !props.parentChannel) {
            widgetDiv.addEventListener('pointerdown', (e) => handlePointerDown(e, widgetDiv));
        }

        // Store top/left if provided (will be applied after deepMerge)
        const explicitTop = props.top;
        const explicitLeft = props.left;

        // Remove from props to prevent them being merged incorrectly
        if (explicitTop !== undefined) delete props.top;
        if (explicitLeft !== undefined) delete props.left;

        // Deep merge props instead of shallow assign to preserve nested object properties.
        // Strip locked style keys first so a preset kit's captured appearance isn't
        // overwritten by the backend's default style object.
        this.deepMerge(widget.props, stripLockedStyleProps(props, widget.hiddenProps));
        // The framework owns the widget type, even if the CSD payload carries one.
        widget.props.type = type;

        // NOW apply explicit position AFTER merge to ensure it overrides defaults
        if (explicitTop !== undefined && explicitLeft !== undefined) {
            widget.props.bounds = widget.props.bounds || {};
            widget.props.bounds.top = explicitTop;
            widget.props.bounds.left = explicitLeft;
        }

        // For comboBox with populate, set automatable to false (plugins can't handle dynamic ranges)
        if (widget.props.type === 'comboBox' && widget.props.populate?.directory) {
            widget.props.automatable = false;
            if (widget.props.channels && widget.props.channels[0]) {
                widget.props.channels[0].type = "string";
            }
        }

        // Clean up redundant IDs: if widget has both id and channels[0].id, prefer channels[0].id
        if (widget.props.id && Array.isArray(widget.props.channels) && widget.props.channels.length > 0) {
            if (widget.props.channels[0].id) {
                // Channel has its own ID, remove redundant widget.id
                if (widget.props.id === widget.props.channels[0].id) {
                    delete widget.props.id;
                }
            } else {
                // Channel doesn't have ID, use widget.id for the channel
                widget.props.channels[0].id = widget.props.id;
                delete widget.props.id;
            }
        }

        // Recalculate derived properties after merging props
        if (Array.isArray(widget.props.channels) && widget.props.channels.length > 0) {
            // Ensure channel has a complete range object with value initialized
            if (!widget.props.channels[0].range) {
                widget.props.channels[0].range = CabbageUtils.getDefaultRange('drag');
            }
            // Initialize value from defaultValue if not set
            if (widget.props.channels[0].range.value === undefined || widget.props.channels[0].range.value === null) {
                widget.props.channels[0].range.value = widget.props.channels[0].range.defaultValue;
            }
            const rng = widget.props.channels[0].range;
            widget.decimalPlaces = CabbageUtils.getDecimalPlaces(rng.increment);
        }

        // Store the minimal original props for grouping/ungrouping
        try {
            const WidgetClass = await widgetConstructors[type];
            const defaultWidget = new WidgetClass();
            const ownDefaults = defaultWidget.props || WidgetClass.initialProps || {};
            const defaultProps = CabbageUtils.createWidgetProps(defaultWidget, type, ownDefaults);
            // Store the raw defaults on the instance so other components (e.g. PropertyPanel)
            // can compare and strip default-valued properties when minimizing props.
            widget.rawDefaults = defaultProps;

            // Use PropertyPanel.minimizePropsForWidget if available for consistent minimization logic
            let minimalProps;
            if (typeof PropertyPanel !== 'undefined' && typeof PropertyPanel.minimizePropsForWidget === 'function') {
                // Create a temp props object with position from widget.props if not in original props
                const propsToMinimize = { ...widget.props };
                minimalProps = PropertyPanel.minimizePropsForWidget(propsToMinimize, widget);
            } else {
                // Fallback to simple minimization
                minimalProps = { ...props };
                // If insert used top/left which were moved into widget.props.bounds and removed from props,
                // inject bounds from the instance so minimization preserves position for newly-inserted widgets.
                if ((!minimalProps.bounds || Object.keys(minimalProps.bounds).length === 0) && widget.props && widget.props.bounds) {
                    minimalProps.bounds = { ...widget.props.bounds };
                }
                const excludeFromJson = ['samples', 'currentCsdFile', 'parameterIndex'];
                excludeFromJson.forEach(prop => delete minimalProps[prop]);
                for (let key in defaultProps) {
                    if (this.deepEqual(minimalProps[key], defaultProps[key]) && key !== 'type') {
                        delete minimalProps[key];
                    }
                }
            }
            widget.originalProps = JSON.parse(JSON.stringify(minimalProps));
        } catch (error) {
            console.error('Failed to minimize props:', error);
            widget.originalProps = JSON.parse(JSON.stringify(props));
        }

        // If this widget has children in the original props (from the CSD file),
        // store them as serializedChildren so they remain minimized during updates
        if (props.children && Array.isArray(props.children) && props.children.length > 0) {
            widget.serializedChildren = JSON.parse(JSON.stringify(props.children));
        }

        // Note: We no longer initialize widget.props.value - widgets read from channels[].range.value directly

        if (!widget.props.currentCsdFile) {
            widget.props.currentCsdFile = currentCsdFile;
        }

        // Duplicate check is now performed in updateWidget before insertion begins
        // This prevents race conditions with pendingWidgets tracking
        console.log("Cabbage: Pushing widget to widgets array", {
            // Add the widget to the global widgets array
            type: widget.props.type,
            id: widgetId,
            parentChannel: widget.props.parentChannel || 'none',
            currentArraySize: widgets.length,
            allExistingIds: widgets.map(w => w.props.id || w.props.channels?.[0]?.id)
        });
        widgets.push(widget);


        // A widget instance is mounted once, with the mode it was created in.
        // Mode changes destroy and recreate widgets, so mount() never has to
        // undo a previous mount.
        const widgetMode = cabbageMode === 'draggable' ? 'edit' : 'performance';

        // Append widget to the form
        if (widget.props.type !== "form") {
            if (typeof widget.render !== 'function') {
                console.error(
                    "Cabbage: insertWidget - widget must implement render() for type:",
                    type,
                    "id:",
                    props.id,
                    "props:",
                    props,
                );
                return;
            }

            WidgetManager.appendToMainForm(widgetDiv);
        } else if (widget.props.type === "form") {
            WidgetManager.setupFormWidget(widget); // Special handling for "form" widgets
        }

        // mount() is the optional one-time setup hook (creating a canvas,
        // render root, registering mode-specific listeners, ...). It runs after
        // the wrapper is in the document and after props are merged, so it can
        // use this.widgetDiv, this.vscode and the final bounds.
        if (typeof widget.mount === 'function') {
            try { widget.mount(widgetDiv, widgetMode); } catch (e) { console.error('Cabbage: widget.mount() threw', e); }
        }

        // Rendering is always owned by the widget. The framework only owns the
        // wrapper; it never inserts widget content itself.
        if (widget.props.type !== "form" && typeof widget.render === 'function') {
            try { widget.render(); } catch (e) { console.error('Cabbage: widget.render() threw', e); }
        }

        // Pointer-event gating is a performance-mode concern. Apply it after
        // mount() so widget-specific listener setup cannot leave an inactive or
        // hidden wrapper swallowing clicks. Forms are excluded because their
        // wrapper semantics differ.
        if (widgetMode === 'performance' && widget.props.type !== 'form') {
            CabbageUtils.applyWidgetPointerEvents(widget, widgetDiv);
        }

        const applyStylesAndChildren = () => {
            WidgetManager.updateWidgetStyles(widgetDiv, widget.props);
            if (widget.props.parentChannel) {
                const parentWidget = widgets.find((candidate) =>
                    candidate && candidate !== widget && candidate.props &&
                    CabbageUtils.getWidgetDivId(candidate.props) === widget.props.parentChannel);
                if (parentWidget) {
                    const parentDivEl = document.getElementById(CabbageUtils.getWidgetDivId(parentWidget.props));
                    WidgetManager.applyChildWidgetStyles(widgetDiv, widget, parentWidget, parentDivEl);
                }
            }

            // Handle children widgets if this is a container
            // Normalize children to array if it's a single object
            if (widget.props.children) {
                if (!Array.isArray(widget.props.children)) {
                    widget.props.children = [widget.props.children];
                }
                WidgetManager.insertChildWidgets(widget, widgetDiv);
            }
        };

        // Apply styles and return the widget properties
        if (vscode) {
            // Use requestAnimationFrame to ensure DOM is ready, then apply styles
            requestAnimationFrame(applyStylesAndChildren);
        }
        else {
            applyStylesAndChildren();
        }

        return widget.props;
    }

    /**
     * Check if a widget with the given ID already exists
     * @param {string} widgetId - The ID to check
     * @param {object} props - The props of the widget being inserted
     * @returns {object} - { isDuplicate: boolean, reason: string, existingWidget: object }
     */
    static checkForDuplicateWidget(widgetId, props) {
        // Check 1: Look for existing widget in the widgets array
        const existingInArray = widgets.find(w => {
            const wId = w.props.id || (w.props.channels?.[0]?.id);
            return wId === widgetId;
        });

        if (existingInArray) {
            return {
                isDuplicate: true,
                reason: `Widget with ID "${widgetId}" already exists in widgets array`,
                existingWidget: existingInArray
            };
        }

        // Check 2: Look for existing DOM element with this ID
        const existingInDOM = document.getElementById(widgetId);
        if (existingInDOM && existingInDOM.cabbageInstance) {
            return {
                isDuplicate: true,
                reason: `DOM element with ID "${widgetId}" already exists`,
                existingWidget: existingInDOM.cabbageInstance
            };
        }

        // Check 3: Check if any widget has this ID in their channels array
        const existingWithChannelId = widgets.find(w => {
            if (Array.isArray(w.props.channels)) {
                return w.props.channels.some(ch => ch.id === widgetId);
            }
            return false;
        });

        if (existingWithChannelId) {
            return {
                isDuplicate: true,
                reason: `Widget "${existingWithChannelId.props.id || existingWithChannelId.props.channels?.[0]?.id}" already has a channel with ID "${widgetId}"`,
                existingWidget: existingWithChannelId
            };
        }

        return { isDuplicate: false };
    }

    /**
     * Appends a widget's DOM element to the MainForm in the editor.
     * @param {HTMLElement} widgetDiv - The widget's DOM element.
     */
    static appendToMainForm(widgetDiv) {
        const form = document.getElementById('MainForm');
        if (form) {
        } else {
        }
        if (form && form.tagName && form.tagName.toLowerCase() !== 'rect') {
            // MainForm is an HTML element - append to it
            form.appendChild(widgetDiv);
        } else {
            // MainForm not found or is an SVG rect - append to appropriate container
            // For plugin mode, use zoom-wrapper if available, otherwise body
            const zoomWrapper = document.getElementById('zoom-wrapper');
            if (zoomWrapper) {
                zoomWrapper.appendChild(widgetDiv);
            } else {
                document.body.appendChild(widgetDiv);
            }
        }

        // Diagnostic: log current MainForm child count and visible child IDs
        try {
            const currentForm = document.getElementById('MainForm');
            if (currentForm) {
                const ids = Array.from(currentForm.children).map(c => c.id || c.tagName);
            } else {
            }
            const found = document.getElementById(widgetDiv.id);
        } catch (e) {
            console.error('Cabbage: appendToMainForm diagnostic failed', e);
        }

        // Log MainForm structure for debugging
    }

    /**
     * Sets up a "form" widget with specific structure and elements, 
     * particularly when using the VSCode extension.
     * @param {object} widget - The "form" widget to set up.
     */
    static setupFormWidget(widget) {
        let formDiv = document.getElementById('MainForm');
        if (!formDiv) {
            formDiv = document.createElement('div');
            formDiv.id = 'MainForm';
            formDiv.style.position = 'relative';

            // Setup for VSCode mode
            if (vscode) {
                formDiv.className = "form resizeOnly";

                // Create the structure inside the form
                const wrapperDiv = document.createElement('div');
                wrapperDiv.className = 'wrapper';

                const contentDiv = document.createElement('div');
                contentDiv.className = 'content widget-menu';
                contentDiv.style.overflowY = 'auto';


                const ulMenu = document.createElement('ul');
                ulMenu.className = 'menu';

                WidgetManager.guardMenuScroll(contentDiv);

                // Populate the menu. Custom widgets live under an expandable
                // "Custom Widgets" item rather than inline with the built-ins.
                ulMenu.innerHTML = WidgetManager.widgetMenuMarkup();

                // Append the inner elements to the form
                contentDiv.appendChild(ulMenu);
                wrapperDiv.appendChild(contentDiv);
                formDiv.appendChild(wrapperDiv);

                // Append the MainForm to the LeftPanel in VSCode
                const leftPanel = document.getElementById('LeftPanel');
                if (leftPanel) {
                    leftPanel.appendChild(formDiv);
                } else {
                    console.error("LeftPanel not found");
                }

                // Create a style element
                const style = document.createElement('style');
                style.textContent = `
                    /* For WebKit browsers (Chrome, Safari) */
                    .wrapper .content::-webkit-scrollbar {
                        width: 12px; /* Width of the scrollbar */
                    }

                    .wrapper .content::-webkit-scrollbar-track {
                        background: #f1f1f1; /* Background of the scrollbar track */
                    }

                    .wrapper .content::-webkit-scrollbar-thumb {
                        background: #888; /* Color of the scrollbar thumb */
                        border-radius: 6px; /* Rounded corners for the thumb */
                    }

                    .wrapper .content::-webkit-scrollbar-thumb:hover {
                        background: #555; /* Color of the thumb on hover */
                    }

                    /* For Firefox */
                    .wrapper .content {
                        scrollbar-width: thin; /* Makes the scrollbar thinner */
                        scrollbar-color: #888 #f1f1f1; /* thumb color and track color */
                    }
                `;

                // Append the style element to the head
                document.head.appendChild(style);
            } else {
                // Fallback for non-VSCode mode
                formDiv.className = "form nonDraggable";
                document.body.appendChild(formDiv);
            }
        }

        // Populate the menu with widget types (works for both new and existing forms)
        if (vscode) {
            const ulMenu = document.querySelector('.menu');
            if (ulMenu) {
                ulMenu.innerHTML = WidgetManager.widgetMenuMarkup();
                WidgetManager.guardMenuScroll(ulMenu.parentElement);
            } else {
                console.error("Cabbage: Could not find .menu element to populate");
            }
        } else {
        }

        // Set MainForm styles and properties
        if (formDiv) {
            formDiv.style.width = widget.props.size.width + "px";
            formDiv.style.height = widget.props.size.height + "px";
            formDiv.style.top = '0px';
            formDiv.style.left = '0px';

            // Update SVG if needed
            if (typeof widget.updateSVG === 'function') {
                widget.updateSVG();
                // Form widget uses 'style' instead of 'colour'
                const fillColor = widget.props.style?.backgroundColor || widget.props.colour?.backgroundColor || '#000000';
                const selectionColour = CabbageColours.invertColor(fillColor);
                CabbageColours.changeSelectedBorderColor(selectionColour);
            }
        } else {
            console.error("MainForm not found");
        }

        // Initialize form event handlers if in vscode mode
        if (typeof acquireVsCodeApi === 'function') {
            setupFormHandlers();
        }
    }

    /**
     * Markup for the insert-widget menu. Built-ins are listed directly.
     * Custom types sit under a "Custom Widgets" row that expands on hover.
     * Widgets discovered in category subfolders are grouped into a nested
     * submenu per category (first folder level only).
     * Expansion is pure CSS (.menuExpandGroup:hover > .customWidgetSubmenu in
     * cabbage.css) — no click/pointerdown handlers here, so selecting the row
     * can never trip the capture-phase pointer listeners that otherwise close
     * the menu.
     */
    static widgetMenuMarkup() {
        const escape = (text) => String(text).replace(/[&<>"']/g, (ch) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[ch]));
        const item = (widgetType) => `<li class="menuItem"><span>${escape(widgetType)}</span></li>`;
        const byCategory = (a, b) => a.localeCompare(b);
        const kitExtraTypes = getActiveKitExtraWidgetTypes();
        const kitExtraSet = new Set(kitExtraTypes);
        const kitName = getActiveWidgetKitName();
        // A kit override wins over a same-named normal custom widget, so hide
        // the shadowed duplicate from the menu.
        const custom = getCustomWidgetTypes().filter((type) => !kitExtraSet.has(type));
        const builtin = getBuiltinWidgetTypes();
        let html = "";
        if (custom.length || kitExtraTypes.length) {
            const allGroups = getCustomWidgetCategories();
            const groups = {};
            for (const [category, types] of Object.entries(allGroups)) {
                const filtered = types.filter((type) => !kitExtraSet.has(type));
                if (filtered.length) {
                    groups[category] = filtered;
                }
            }
            const uncategorised = (groups[""] || []).slice().sort(byCategory);
            const categories = Object.keys(groups).filter((category) => category).sort(byCategory);

            let customItems = uncategorised.map(item).join("");
            for (const category of categories) {
                const types = groups[category].slice().sort(byCategory);
                customItems += `<li class="menuExpandGroup">
                    <div class="menuExpand">
                        <span class="menuItemLabel">${escape(category)}</span>
                        <span class="menuItemChevron" aria-hidden="true">&#9656;</span>
                    </div>
                    <ul class="customWidgetSubmenu">${types.map(item).join("")}</ul>
                </li>`;
            }

            // Kit-only widget types. Built-in overrides are intentionally not
            // listed again — they already appear once in the built-in list and
            // resolve to the active kit's class at instantiation time.
            if (kitExtraTypes.length) {
                const types = kitExtraTypes.slice().sort(byCategory);
                customItems += `<li class="menuExpandGroup">
                    <div class="menuExpand">
                        <span class="menuItemLabel">${escape(kitName || 'Kit Widgets')}</span>
                        <span class="menuItemChevron" aria-hidden="true">&#9656;</span>
                    </div>
                    <ul class="customWidgetSubmenu">${types.map(item).join("")}</ul>
                </li>`;
            }

            html += `<li class="menuExpandGroup">
                <div class="menuExpand">
                    <span class="menuItemLabel">Custom Widgets</span>
                    <span class="menuItemChevron" aria-hidden="true">&#9656;</span>
                </div>
                <ul class="customWidgetSubmenu">${customItems}</ul>
            </li>
            <li class="menuSeparator" aria-hidden="true"></li>`;
        }
        html += builtin.map(item).join("");
        return html;
    }

    /**
     * Keep scrollbar / wheel interaction inside the insert menu from bubbling
     * to the form, which hides the menu on pointerdown. Attached once per
     * content element, including menus that already existed in the webview HTML.
     */
    static guardMenuScroll(contentDiv) {
        if (!contentDiv) {
            return;
        }
        contentDiv.classList.add('widget-menu');
        if (contentDiv.dataset && contentDiv.dataset.cabbageScrollGuard === '1') {
            return;
        }
        if (contentDiv.dataset) {
            contentDiv.dataset.cabbageScrollGuard = '1';
        }
        const preventClose = (e) => {
            e.stopPropagation();
        };
        contentDiv.addEventListener('mousedown', preventClose);
        contentDiv.addEventListener('pointerdown', preventClose);
        contentDiv.addEventListener('wheel', preventClose, { passive: true });
    }

    /**
     * Rebuilds the form's right-click widget insertion menu from the current
     * widget registry (built-in + custom). Called when late-discovered custom
     * widgets arrive after the form was created — without this the context
     * menu only ever shows the built-ins.
     * Re-attached menu items use the last right-click position so insertion
     * matches the original menu behaviour.
     */
    static refreshWidgetMenu() {
        try {
            const ulMenu = document.querySelector('.menu');
            if (!ulMenu) {
                return;
            }
            const currentWidgetTypes = getCustomWidgetTypes().concat(getBuiltinWidgetTypes());
            ulMenu.innerHTML = WidgetManager.widgetMenuMarkup();
            WidgetManager.guardMenuScroll(ulMenu.parentElement);

            // Bind insertion for the rebuilt items. Items created before a
            // setupFormHandlers() pass already have listeners; skip those to
            // avoid double-insertion.
            ulMenu.querySelectorAll('.menuItem').forEach((item) => {
                if (item.dataset && item.dataset.cabbageBound === '1') { return; }
                if (item.dataset) { item.dataset.cabbageBound = '1'; }
                item.addEventListener("pointerdown", async (e) => {
                    e.stopImmediatePropagation();
                    e.stopPropagation();
                    let parent = e.target.closest('.wrapper');
                    if (parent && parent.id === 'dynamicContextMenu') {
                        return;
                    }
                    const { cabbageMode: mode } = await import("./sharedState.js");
                    if (mode !== 'draggable') {
                        console.warn('Cabbage: Insert widget prevented when not in draggable mode');
                        return;
                    }
                    const type = (e.target.textContent || '').trim();
                    if (!type) { return; }
                    const contextMenu = document.querySelector(".wrapper");
                    if (contextMenu) { contextMenu.style.visibility = "hidden"; }
                    await WidgetManager.insertWidgetFromMenu(type);
                });
            });
            console.log(`Cabbage: widget menu refreshed (${currentWidgetTypes.length} types)`);
        } catch (err) {
            console.error('Cabbage: refreshWidgetMenu failed:', err);
        }
    }

    /**
     * Shared insertion path for menu items bound by refreshWidgetMenu().
     */
    static async insertWidgetFromMenu(type) {
        const { postMessageToVSCode } = await import("./sharedState.js");
        const pos = (typeof window !== 'undefined' && window.__cabbageInsertPosition) || { x: 40, y: 40 };
        console.warn("Cabbage: Adding widget of type:", type);
        const uniqueId = CabbageUtils.getUniqueId(type, widgets);
        let insertProps = { channels: [{ id: uniqueId }], top: pos.y - 20, left: pos.x - 20 };
        let candidateIds = [uniqueId];
        if (type === 'xyPad') {
            const isChannelTaken = (id) => widgets.some(w => w.props && Array.isArray(w.props.channels) && w.props.channels.some(c => c && c.id === id));
            let base = uniqueId;
            let counter = 0;
            while (isChannelTaken(`${base}x`) || isChannelTaken(`${base}y`)) {
                counter += 1;
                base = `${uniqueId}${counter}`;
            }
            candidateIds = [`${base}x`, `${base}y`];
            const xyPadDefaults = await WidgetManager.createWidget('xyPad');
            const defaultRanges = (xyPadDefaults && Array.isArray(xyPadDefaults.props.channels))
                ? xyPadDefaults.props.channels.map(c => JSON.parse(JSON.stringify((c && c.range) || {})))
                : [{}, {}];
            insertProps = {
                channels: [
                    { id: candidateIds[0], event: 'mouseDragX', range: defaultRanges[0] || {} },
                    { id: candidateIds[1], event: 'mouseDragY', range: defaultRanges[1] || {} }
                ],
                top: pos.y - 20,
                left: pos.x - 20
            };
        }
        await WidgetManager.insertWidget(type, insertProps, WidgetManager.getCurrentCsdPath());
        const inserted = widgets.find(w => w.props && (candidateIds.includes(w.props.id) || (Array.isArray(w.props.channels) && w.props.channels.some(c => c && candidateIds.includes(c.id)))));
        if (inserted) {
            const src = inserted.originalProps || inserted.props || {};
            const payload = JSON.parse(JSON.stringify(src));
            if (inserted.props) {
                if (!payload.id && inserted.props.id) payload.id = inserted.props.id;
                if (!payload.type && inserted.props.type) payload.type = inserted.props.type;
                if ((!payload.channels || payload.channels.length === 0) && Array.isArray(inserted.props.channels) && inserted.props.channels.length > 0) {
                    payload.channels = inserted.props.channels.map(c => ({ id: c.id }));
                }
            }
            postMessageToVSCode({ command: 'updateWidgetProps', text: JSON.stringify(payload) });
        } else {
            console.error("Cabbage: Unable to find inserted widget instance in widgets[] - cannot send update to VS Code");
        }
    }

    /**
     * Returns the absolute top/left origin of a widget, walking parentChannel
     * links. Child widget instance bounds are stored relative to their parent.
     */
    static getWidgetAbsoluteOrigin(widget) {
        let left = Number(widget?.props?.bounds?.left ?? 0) || 0;
        let top = Number(widget?.props?.bounds?.top ?? 0) || 0;
        const seen = new Set();
        let parentChannel = widget?.props?.parentChannel;
        while (parentChannel && !seen.has(parentChannel)) {
            seen.add(parentChannel);
            const parent = widgets.find((candidate) =>
                candidate && candidate !== widget && candidate.props &&
                CabbageUtils.getWidgetDivId(candidate.props) === parentChannel);
            if (!parent) {
                break;
            }
            left += Number(parent.props?.bounds?.left ?? 0) || 0;
            top += Number(parent.props?.bounds?.top ?? 0) || 0;
            parentChannel = parent.props.parentChannel;
        }
        return { left, top };
    }

    /**
     * Applies wrapper styling for a child widget using relative bounds plus
     * the parent's absolute origin.
     */
    static applyChildWidgetStyles(childDiv, childWidget, parentWidget, parentDiv = null) {
        if (!childDiv || !childWidget || !childWidget.props || !parentWidget) {
            return;
        }
        const bounds = childWidget.props.bounds || {};
        const origin = WidgetManager.getWidgetAbsoluteOrigin(parentWidget);
        const absoluteLeft = origin.left + (Number(bounds.left ?? 0) || 0);
        const absoluteTop = origin.top + (Number(bounds.top ?? 0) || 0);

        childDiv.style.position = 'absolute';
        childDiv.style.top = '0px';
        childDiv.style.left = '0px';
        childDiv.style.transform = `translate(${absoluteLeft}px, ${absoluteTop}px)`;
        if (bounds.width !== undefined) {
            childDiv.style.width = bounds.width + 'px';
        }
        if (bounds.height !== undefined) {
            childDiv.style.height = bounds.height + 'px';
        }
        childDiv.setAttribute('data-x', absoluteLeft);
        childDiv.setAttribute('data-y', absoluteTop);
        childDiv.setAttribute('data-parent-channel', CabbageUtils.getWidgetDivId(parentWidget.props));

        const baseZIndex = 1000;
        const parentStyleZ = parentDiv ? parseInt(parentDiv.style.zIndex, 10) : NaN;
        const parentIndex = Number(parentWidget.props?.zIndex ?? 0) || 0;
        const parentZ = Number.isFinite(parentStyleZ) ? parentStyleZ : baseZIndex + parentIndex;
        const childIndex = Number(childWidget.props?.zIndex ?? 0) || 0;
        childDiv.style.zIndex = (parentZ + childIndex + 1).toString();

        if (cabbageMode === 'draggable') {
            childDiv.style.pointerEvents = 'none';
        } else {
            // Respect the child's own visible/active state; forcing 'auto'
            // would undo pointer-event gating and let hidden/inactive children
            // swallow clicks.
            CabbageUtils.applyWidgetPointerEvents(childWidget, childDiv);
        }
    }

    /**
     * Serialises child reconciliation per parent container.
     */
    static insertChildWidgets(parentWidget, parentDiv) {
        if (!parentWidget || !parentWidget.props) {
            return Promise.resolve();
        }
        const parentId = CabbageUtils.getWidgetDivId(parentWidget.props);
        if (!parentId) {
            return Promise.resolve();
        }
        const previous = WidgetManager.childReconcileQueues.get(parentId) || Promise.resolve();
        const task = () => WidgetManager.reconcileChildWidgetsNow(parentWidget, parentDiv);
        const queued = previous.then(task, task);
        const settled = queued.catch(() => {});
        WidgetManager.childReconcileQueues.set(parentId, settled);
        settled.then(() => {
            if (WidgetManager.childReconcileQueues.get(parentId) === settled) {
                WidgetManager.childReconcileQueues.delete(parentId);
            }
        });
        return queued;
    }

    /**
     * Reconciles a parent widget's props.children against the widget registry
     * and DOM: inserts new children, updates existing children in place, and
     * removes stale children/subtrees. Saves/loads and dynamic cabbageCreate
     * updates all flow through here.
     */
    static async reconcileChildWidgetsNow(parentWidget, parentDiv) {
        if (!parentWidget || !parentWidget.props) {
            return;
        }
        const parentId = CabbageUtils.getWidgetDivId(parentWidget.props);
        if (!parentId) {
            return;
        }
        const parentDivEl = parentDiv || document.getElementById(parentId);
        if (parentWidget.props.children === undefined || parentWidget.props.children === null) {
            parentWidget.props.children = [];
        } else if (!Array.isArray(parentWidget.props.children)) {
            parentWidget.props.children = [parentWidget.props.children];
        }

        const removeSubtree = (rootWidget) => {
            if (!rootWidget || !rootWidget.props) {
                return;
            }
            const rootId = CabbageUtils.getWidgetDivId(rootWidget.props);
            const descendants = widgets.filter((candidate) =>
                candidate && candidate !== rootWidget && candidate.props &&
                candidate.props.parentChannel === rootId);
            for (const descendant of descendants) {
                removeSubtree(descendant);
            }
            WidgetManager.unmountWidget(rootWidget);
            const index = widgets.indexOf(rootWidget);
            if (index !== -1) {
                widgets.splice(index, 1);
            }
            const rootDiv = rootId ? document.getElementById(rootId) : null;
            if (rootDiv && (rootDiv.cabbageInstance === rootWidget || !rootDiv.cabbageInstance)) {
                rootDiv.remove();
            }
        };

        const desiredIds = new Set();
        const entries = [];
        for (const childProps of parentWidget.props.children) {
            if (!childProps || typeof childProps !== 'object') {
                continue;
            }
            const childId = CabbageUtils.getWidgetDivId(childProps);
            if (!childId) {
                console.warn('Cabbage: Skipping child widget without id/channel');
                continue;
            }
            if (desiredIds.has(childId)) {
                console.warn(`Cabbage: Skipping duplicate child widget "${childId}"`);
                continue;
            }
            desiredIds.add(childId);
            entries.push(childProps);
        }

        // Remove direct children no longer present in props.children.
        const staleChildren = widgets.filter((candidate) =>
            candidate && candidate.props && candidate.props.parentChannel === parentId &&
            !desiredIds.has(CabbageUtils.getWidgetDivId(candidate.props)));
        for (const stale of staleChildren) {
            removeSubtree(stale);
        }

        // Remove any orphaned DOM nodes still marked as children of this parent.
        try {
            document.querySelectorAll('[data-parent-channel]').forEach((childDiv) => {
                if (childDiv.getAttribute('data-parent-channel') !== parentId) {
                    return;
                }
                if (!desiredIds.has(childDiv.id)) {
                    const instance = childDiv.cabbageInstance;
                    if (instance) {
                        removeSubtree(instance);
                    } else {
                        childDiv.remove();
                    }
                }
            });
        } catch (e) {
            console.error('Cabbage: Failed to prune stale child DOM nodes:', e);
        }

        for (const childProps of entries) {
            const childId = CabbageUtils.getWidgetDivId(childProps);
            if (!childProps.type) {
                console.warn(`Cabbage: Child widget "${childId}" has no type; skipping`);
                continue;
            }

            let existingWidget = widgets.find((candidate) =>
                candidate && candidate.props && candidate.props.parentChannel === parentId &&
                CabbageUtils.getWidgetDivId(candidate.props) === childId);
            let childDiv = document.getElementById(childId);

            if (!existingWidget) {
                const globalMatch = widgets.find((candidate) =>
                    candidate && candidate.props &&
                    CabbageUtils.getWidgetDivId(candidate.props) === childId);
                if (globalMatch) {
                    if (!globalMatch.props.parentChannel) {
                        // A stale top-level node with the same id blocks insertion.
                        removeSubtree(globalMatch);
                    } else if (globalMatch.props.parentChannel === parentId) {
                        existingWidget = globalMatch;
                    } else {
                        console.warn(`Cabbage: Child "${childId}" already belongs to another parent; skipping`);
                        continue;
                    }
                }
            }

            if (existingWidget && !childDiv) {
                // DOM node vanished; recreate the child below.
                removeSubtree(existingWidget);
                existingWidget = null;
            }
            if (existingWidget && existingWidget.props.type !== childProps.type) {
                removeSubtree(existingWidget);
                existingWidget = null;
            }

            const incoming = {
                ...childProps,
                bounds: { ...(childProps.bounds || {}) },
                parentChannel: parentId
            };
            if (Array.isArray(childProps.children)) {
                incoming.children = JSON.parse(JSON.stringify(childProps.children));
            }

            if (existingWidget) {
                const changes = { props: new Set(), values: new Set() };
                WidgetManager.deepMerge(
                    existingWidget.props,
                    stripLockedStyleProps(incoming, existingWidget.hiddenProps),
                    changes,
                    null,
                    existingWidget.channelNames
                );
                // Keep the parent/child relationship and relative bounds canonical.
                existingWidget.props.parentChannel = parentId;
                existingWidget.props.bounds = { ...(childProps.bounds || {}) };

                if (changes.props.size > 0 || changes.values.size > 0) {
                    if (typeof existingWidget.render === 'function') {
                        try {
                            existingWidget.render({
                                props: Array.from(changes.props),
                                values: Array.from(changes.values),
                            });
                        } catch (e) {
                            console.error('Cabbage: widget.render() threw', e);
                        }
                    }
                }
                if (childDiv) {
                    if (childDiv.cabbageInstance !== existingWidget) {
                        childDiv.cabbageInstance = existingWidget;
                        existingWidget.widgetDiv = childDiv;
                    }
                    WidgetManager.applyChildWidgetStyles(childDiv, existingWidget, parentWidget, parentDivEl);
                }
                if (Array.isArray(existingWidget.props.children)) {
                    await WidgetManager.insertChildWidgets(existingWidget, childDiv);
                }
            } else {
                if (childDiv && childDiv !== parentDivEl) {
                    const staleInstance = childDiv.cabbageInstance;
                    if (staleInstance) {
                        removeSubtree(staleInstance);
                    } else {
                        childDiv.remove();
                    }
                }

                try {
                    await WidgetManager.insertWidget(
                        childProps.type,
                        { ...incoming, bounds: { ...(childProps.bounds || {}) } },
                        parentWidget.props.currentCsdFile
                    );
                } catch (e) {
                    console.error(`Cabbage: Failed to insert child widget "${childId}":`, e);
                    continue;
                }

                const insertedDiv = document.getElementById(childId);
                const insertedWidget = insertedDiv?.cabbageInstance ||
                    widgets.find((candidate) =>
                        candidate && candidate.props &&
                        CabbageUtils.getWidgetDivId(candidate.props) === childId);
                if (insertedDiv && insertedWidget) {
                    insertedWidget.props.parentChannel = parentId;
                    WidgetManager.applyChildWidgetStyles(insertedDiv, insertedWidget, parentWidget, parentDivEl);
                    if (Array.isArray(insertedWidget.props.children)) {
                        await WidgetManager.insertChildWidgets(insertedWidget, insertedDiv);
                    }
                    // For in-place child widgets (e.g. genTable), the initial
                    // render() call in insertWidget may fire before styles are
                    // applied; re-invoke once after layout settles.
                    if (typeof insertedWidget.render === 'function') {
                        const renderInsertedChild = () => {
                            try { insertedWidget.render(); } catch (e) {
                                console.error('Cabbage: deferred render for child widget failed', e);
                            }
                        };
                        if (typeof requestAnimationFrame === 'function') {
                            requestAnimationFrame(renderInsertedChild);
                        } else {
                            renderInsertedChild();
                        }
                    }
                } else {
                    console.error(`Cabbage: Child div for ${childId} NOT FOUND!`);
                }
            }
        }

        if (parentDivEl && !parentWidget.props.parentChannel) {
            const baseZIndex = 1000;
            const parentIndex = Number(parentWidget.props?.zIndex ?? 0) || 0;
            parentDivEl.style.zIndex = (baseZIndex + parentIndex).toString();
        }

        // Apply the container's visibility to its children. A hidden parent
        // keeps newly added children hidden as well.
        CabbageUtils.applyContainerVisibility(parentWidget, parentWidget.props.visible !== false);
    } static handleRadioGroup(radioGroup, activeChannel) {
        handleRadioGroup(radioGroup, activeChannel);
    }
    static updateWidgetStyles(widgetDiv, props) {
        widgetDiv.style.position = 'absolute';
        widgetDiv.style.top = '0px'; // Reset top position
        widgetDiv.style.left = '0px'; // Reset left position

        // Apply position and size based on widget properties
        if (typeof props?.bounds === 'object' && props.bounds !== null) {
            widgetDiv.style.transform = `translate(${props.bounds.left}px, ${props.bounds.top}px)`;
            widgetDiv.style.width = props.bounds.width + 'px';
            widgetDiv.style.height = props.bounds.height + 'px';

            widgetDiv.setAttribute('data-x', props.bounds.left);
            widgetDiv.setAttribute('data-y', props.bounds.top);
        } else if (props && props.size && typeof props.size === 'object') {
            widgetDiv.style.width = props.size.width + 'px';
            widgetDiv.style.height = props.size.height + 'px';
        }

        // Set zIndex based on widget index property, ensuring widgets appear above the main form (zIndex: 0)
        const baseZIndex = 1000; // Base zIndex higher than main form
        let widgetIndex = 0;
        if (props?.zIndex !== undefined && props?.zIndex !== null) {
            const parsed = parseInt(props.zIndex, 10);
            if (!isNaN(parsed)) {
                widgetIndex = parsed;
            }
        }
        widgetDiv.style.zIndex = (baseZIndex + widgetIndex).toString();
    }

    /**
    * Helper function to check if two channel values match
    * Handles both string channels and object channels (for xyPad)
    */
    static channelsMatch(channel1, channel2) {
        // If both are strings, do simple comparison
        if (typeof channel1 === 'string' && typeof channel2 === 'string') {
            return channel1 === channel2;
        }

        // If both are objects, compare their id fields (or x field as fallback)
        if (typeof channel1 === 'object' && channel1 !== null && typeof channel2 === 'object' && channel2 !== null) {
            const id1 = channel1.id || channel1.x;
            const id2 = channel2.id || channel2.x;
            console.log(`channelsMatch: comparing object channels: id1="${id1}" vs id2="${id2}" => ${id1 === id2}`);
            return id1 === id2
        }

        // If one is string and one is object, check if string matches id, x, or y
        if (typeof channel1 === 'string' && typeof channel2 === 'object' && channel2 !== null) {
            return channel1 === channel2.id || channel1 === channel2.x || channel1 === channel2.y;
        }
        if (typeof channel1 === 'object' && channel1 !== null && typeof channel2 === 'string') {
            return channel1.id === channel2 || channel1.x === channel2 || channel1.y === channel2;
        }

        return false;
    }

    /**
    * This is called from the plugin and updates a corresponding widget.
    * It searches for a widget based on its 'channel' property and updates its data and display.
    * If the widget is not found, it attempts to create a new widget based on the provided data.
    * @param {object} obj - JSON object pertaining to the widget that needs updating.
    */
    static async updateWidget(obj) {
        if (!obj.id) {
            console.error("WidgetManager.updateWidget: No 'id' in update message. Old 'channel' syntax is no longer supported.");
            return;
        }
        // console.log(`WidgetManager.updateWidget: Called with obj.id=${obj.id}, hasWidgetJson=${!!obj.widgetJson}, hasValue=${!!obj.value}`);
        // Extract channel ID for logging
        const channelStr = obj.id;
        //console.log(`WidgetManager.updateWidget: Extracted channelStr: ${channelStr}`);
        // Check if 'widgetJson' exists, otherwise use 'value'
        let data = obj.widgetJson ? JSON.parse(obj.widgetJson) : obj.value;
        // console.log(`WidgetManager.updateWidget: Parsed data type=${typeof data}, isObject=${typeof data === 'object'}`);

        // Determine the channel to use for finding the widget
        // If data is a primitive (number, string), use obj.id directly
        const channelToFind = (typeof data === 'object' && data !== null)
            ? (data.id || (data.channels && data.channels.length > 0 && data.channels[0].id) || obj.id)
            : obj.id;
        //console.log(`WidgetManager.updateWidget: Channel to find: ${channelToFind}`);

        const widget = widgets.find(w => {
            return WidgetManager.channelsMatch(w.props.channel, channelToFind) ||
                (w.props.channels && w.props.channels.some(c => WidgetManager.channelsMatch(c, channelToFind))) ||
                w.props.id === channelToFind;
        });
        // console.log(`WidgetManager.updateWidget: Found widget for ${channelToFind}:`, widget ? `type=${widget.props.type}` : 'NOT FOUND');
        let widgetFound = false;

        // Check if this is a child widget
        const isChildWidget = widget && widget.props.parentChannel;
        if (isChildWidget) {
            //console.log(`WidgetManager.updateWidget: ${channelStr} is a child of ${widget.props.parentChannel}`);
        }

        if (widget) {
            // console.log(`WidgetManager.updateWidget: Inside widget branch, hasValue=${obj.hasOwnProperty('value')}, hasWidgetJson=${obj.hasOwnProperty('widgetJson')}`);
            const channelId = CabbageUtils.getWidgetDivId(widget.props, 0);
            // console.log(`WidgetManager.updateWidget: channel=${obj.channel}, value=${obj.value}, widgetJson=${obj.widgetJson}, widget type=${widget.props.type}, isDragging=${widget.isDragging}`);
            // widget.props.currentCsdFile = obj.currentCsdPath;
            // WidgetManager.currentCsdPath = obj.currentCsdPath;
            //if only updating value..
            if (obj.hasOwnProperty('value') && !obj.hasOwnProperty('widgetJson')) {
                //console.log(`WidgetManager.updateWidget: Value-only update for ${widget.props.type}, value=${obj.value}`);
                // Special handling for xyPad - determine which axis to update
                if (widget.props.type === "xyPad") {
                    //console.log(`WidgetManager.updateWidget: Handling xyPad update`);
                    if (obj.value != null && !isNaN(obj.value)) {
                        // Determine which axis by checking if obj.id matches x or y
                        const channelStr = obj.id;
                        const xChannelId = CabbageUtils.getChannelId(widget.props, 0);
                        const yChannelId = CabbageUtils.getChannelId(widget.props, 1);
                        const isXChannel = channelStr === xChannelId;
                        const isYChannel = channelStr === yChannelId;
                        //console.log(`WidgetManager.updateWidget: xyPad - channelStr=${channelStr}, xChannelId=${xChannelId}, yChannelId=${yChannelId}, isX=${isXChannel}, isY=${isYChannel}`);

                        if (isXChannel || isYChannel) {
                            const axis = isXChannel ? 'x' : 'y';
                            const range = CabbageUtils.getChannelRange(widget.props, isXChannel ? 0 : 1);
                            //console.log(`WidgetManager.updateWidget: xyPad - axis=${axis}, range=`, range);

                            // Normalize the value to [0,1] based on the range
                            let normalizedValue;
                            if (obj.value >= 0 && obj.value <= 1) {
                                // Value is already normalized
                                normalizedValue = obj.value;
                            } else {
                                // Convert from actual value to normalized [0,1]
                                normalizedValue = (obj.value - range.min) / (range.max - range.min);
                                normalizedValue = Math.max(0, Math.min(1, normalizedValue)); // Clamp to [0,1]
                            }

                            // Update the ball position
                            if (isXChannel) {
                                widget.ballX = normalizedValue;
                            } else {
                                widget.ballY = normalizedValue;
                            }

                            // Redraw the widget
                            const channelIndex = isXChannel ? 0 : 1;
                            if (typeof widget.render === 'function') {
                                try {
                                    widget.render({
                                        values: [widget.channelNames?.[channelIndex] ?? channelIndex],
                                    });
                                } catch (e) {
                                    console.error('Cabbage: widget.render() threw', e);
                                }
                            }
                        }
                    }
                    return; // Early return for xyPad
                }

                // Don't update value for sliders that are currently being dragged
                if (!(["rotarySlider", "horizontalSlider", "verticalSlider", "numberSlider", "horizontalRangeSlider"].includes(widget.props.type) && widget.isDragging)) {
                    //console.log(`WidgetManager.updateWidget: Updating value for ${widget.props.type}, not dragging`);
                    if (obj.value != null) {
                        // Values from backend are always in full range (not normalized)
                        // as per architecture documented in cabbage.js and CLAUDE.md
                        const newValue = obj.value;

                        // For multi-channel widgets, find which channel to update
                        let changedChannel = 0;
                        if (widget.props.channels && Array.isArray(widget.props.channels) && widget.props.channels.length > 1) {
                            // Find the channel index that matches obj.id
                            const channelIndex = widget.props.channels.findIndex(c => WidgetManager.channelsMatch(c, channelToFind));
                            if (channelIndex !== -1) {
                                // Update the specific channel's value
                                changedChannel = channelIndex;
                                widget.props.channels[channelIndex].range.value = newValue;
                            } else {
                                console.warn(`WidgetManager: Could not find channel index for ${channelToFind} in widget ${widget.props.type}`);
                            }
                        } else {
                            // Single-channel widget - update channels[0].range.value
                            if (widget.props.channels && widget.props.channels[0] && widget.props.channels[0].range) {
                                widget.props.channels[0].range.value = newValue;
                            }
                        }

                        // The widget owns its inner DOM.
                        if (typeof widget.render === 'function') {
                            try {
                                widget.render({
                                    values: [widget.channelNames?.[changedChannel] ?? changedChannel],
                                });
                            } catch (e) {
                                console.error('Cabbage: widget.render() threw', e);
                            }
                        }
                    } else {
                        console.log(`Skipping value update because obj.value is null/undefined: ${obj.value}`);
                    }
                } else {
                    // console.log(`WidgetManager.updateWidget: skipping update for dragging ${widget.props.type}`);
                }
                return; // Early return
            }

            // console.log(`WidgetManager.updateWidget: Reached deepMerge section for ${widget.props.type}, widgetJson present`);
            //console.log(`WidgetManager.updateWidget: Data merge update for ${widget.props.type}`);
            // Update widget properties - deepMerge handles channels[].range.value automatically
            //console.log(`WidgetManager.updateWidget: Merging data into widget props`);
            // For csoundOutput widgets, preserve accumulated console text across widget updates.
            // The C++ side sends the default label text ("Csound Output") in every widgetUpdate,
            // but the JS widget accumulates runtime messages in label.text — we must not wipe them.
            const preservedCsoundText = (widget.props.type === 'csoundOutput' && widget.props.label?.text)
                ? widget.props.label.text : null;
            const changes = { props: new Set(), values: new Set() };
            WidgetManager.deepMerge(
                widget.props,
                stripLockedStyleProps(data, widget.hiddenProps),
                changes,
                null,
                widget.channelNames,
            );
            if (preservedCsoundText !== null && widget.props.label) {
                widget.props.label.text = preservedCsoundText;
                changes.props.add('label');
            }
            const hasChanges = changes.props.size > 0 || changes.values.size > 0;

            widgetFound = true;
            if (widget.props.type === "form") {
                // Special handling for form widget
                const form = document.getElementById('MainForm');
                if (form) {
                    form.style.width = widget.props.size.width + "px";
                    form.style.height = widget.props.size.height + "px";

                    // Ensure SVG is present and updated
                    if (typeof widget.updateSVG === 'function') {
                        widget.updateSVG();
                    }
                } else {
                    console.error("MainForm not found");
                }
            }
            else {
                // Existing code for other widget types
                const widgetDiv = CabbageUtils.getWidgetDiv(channelId);
                // console.log(`WidgetManager.updateWidget: widgetDiv lookup for ${channelId}: ${widgetDiv ? 'FOUND' : 'NULL'}`);
                if (widgetDiv) {
                    if (widget.props.type === 'csoundOutput') {
                        WidgetManager.updateWidgetStyles(widgetDiv, widget.props);
                    }

                    if (widget.props.type === 'csoundOutput') {
                        // csoundOutput is the one widget whose textarea must keep its
                        // scroll position and accumulated console text. Update styles
                        // in place instead of re-rendering it.
                        const textarea = widgetDiv.querySelector('textarea');
                        if (textarea) {
                            const { style } = widget.props;
                            const fontSize = style.fontSize === 'auto'
                                ? Math.max(widget.props.bounds.height * 0.8, 12)
                                : style.fontSize;
                            textarea.style.backgroundColor = style.backgroundColor;
                            textarea.style.color = style.fontColor;
                            textarea.style.fontFamily = style.fontFamily;
                            textarea.style.fontSize = fontSize + 'px';
                            textarea.style.opacity = style.opacity;
                            textarea.style.display = widget.props.visible ? 'block' : 'none';
                        }
                    } else {
                        // The widget owns its inner DOM. Update wrapper styles
                        // (respecting parent-relative positioning), then render.
                        if (widget.props.parentChannel) {
                            const parentWidget = widgets.find((candidate) =>
                                candidate && candidate !== widget && candidate.props &&
                                CabbageUtils.getWidgetDivId(candidate.props) === widget.props.parentChannel);
                            if (parentWidget) {
                                const parentDivEl = document.getElementById(CabbageUtils.getWidgetDivId(parentWidget.props));
                                WidgetManager.applyChildWidgetStyles(widgetDiv, widget, parentWidget, parentDivEl);
                            } else {
                                WidgetManager.updateWidgetStyles(widgetDiv, widget.props);
                            }
                        } else {
                            WidgetManager.updateWidgetStyles(widgetDiv, widget.props);
                        }

                        if (hasChanges && typeof widget.render === 'function') {
                            try {
                                widget.render({
                                    props: Array.from(changes.props),
                                    values: Array.from(changes.values),
                                });
                            } catch (e) {
                                console.error('Cabbage: widget.render() threw', e);
                            }
                        }

                        // Reconcile children when the child list changed: insert
                        // new children, update existing children, remove stale ones.
                        if (widget.props.children !== undefined && changes.props.has('children')) {
                            await WidgetManager.insertChildWidgets(widget, widgetDiv);
                        }
                    }
                } else {
                    const channelStr = CabbageUtils.getWidgetDivId(widget.props, 0);
                    console.error(`Widget div for channel ${channelStr} not found`);
                }
            }
        } else {
            // console.log(`WidgetManager.updateWidget: Widget not found in top-level array, checking for child widgets`);
            // Widget not found in top-level array. Check if it's a child of any container widget (group/image)
            const parentWithChild = widgets.find(w => w.props.children && Array.isArray(w.props.children) && w.props.children.some(c => CabbageUtils.getWidgetDivId(c) === obj.id));
            // console.log(`WidgetManager.updateWidget: Parent with child found:`, parentWithChild ? `type=${parentWithChild.props.type}` : 'null');
            if (parentWithChild) {
                // console.log(`WidgetManager.updateWidget: Updating child widget in parent ${parentWithChild.props.channel}`);
                const childProps = parentWithChild.props.children.find(c => CabbageUtils.getWidgetDivId(c) === obj.id);
                // console.log(`WidgetManager.updateWidget: Child props found:`, childProps);

                // If data is an object (and not null/array) merge it, otherwise treat as a value update
                if (data && typeof data === 'object' && !Array.isArray(data)) {
                    console.log(`Child merge case: data =`, JSON.stringify(data, null, 2));
                    // Convert absolute bounds back to relative bounds before merging
                    if (data.bounds && parentWithChild.props.bounds) {
                        const relativeBounds = {
                            ...data.bounds,
                            left: data.bounds.left - parentWithChild.props.bounds.left,
                            top: data.bounds.top - parentWithChild.props.bounds.top
                        };
                        data = { ...data, bounds: relativeBounds };
                    }
                    WidgetManager.deepMerge(childProps, data);
                } else {
                    console.log(`Child value update: data = ${data} (type: ${typeof data})`);
                    if (data != null) {
                        childProps.value = data;
                    } else {
                        console.log(`Skipping child value update because data is null/undefined`);
                    }
                }

                // Update child DOM / instance if present
                const objChannelId = obj.id;
                const childDiv = document.getElementById(objChannelId);
                if (childDiv) {
                    // Prefer canonical attached instance
                    const instance = childDiv.cabbageInstance || Object.values(childDiv).find(v => v && typeof v.render === 'function');
                    if (instance) {
                        WidgetManager.deepMerge(instance.props, childProps);
                        instance.widgetDiv = childDiv;
                        instance.render();
                        console.warn("Cabbage: Updated child widget instance", obj.id, instance.props.value);
                    } else {
                        // Fallback: create a temporary widget instance to render
                        const tempWidget = await WidgetManager.createWidget(childProps.type);
                        WidgetManager.deepMerge(tempWidget.props, childProps);
                        tempWidget.widgetDiv = childDiv;
                        tempWidget.render();
                        console.warn("Cabbage: Updated temporary child widget", obj.id);
                    }
                } else {
                    console.warn(`Cabbage: child div for ${obj.id} not found in DOM`);
                }
                widgetFound = true;
            } else {
                // obj.id contains the identifier sent from the backend
            }
        }
        // If the widget is not found, attempt to create a new widget from the provided data
        if (!widgetFound) {
            console.log(`WidgetManager.updateWidget: Widget not found, attempting to create new widget`);
            // If this is a value-only update (no widgetJson field), we can't create a widget
            if (obj.hasOwnProperty('value') && !obj.hasOwnProperty('widgetJson')) {
                const channelStr = obj.id;
                console.warn(`Cabbage: Cannot update value for non-existent widget "${channelStr}". Widget must be defined in the CSD file first.`);
                return;
            }

            try {
                let p = typeof data === 'string' ? JSON.parse(data) : data;
                //console.log(`WidgetManager.updateWidget: Parsed props for new widget:`, p);

                // If the parsed data has a 'type' property, insert a new widget into the form
                if (p.hasOwnProperty('type')) {
                    const widgetId = p.id || (p.channels && p.channels.length > 0 && p.channels[0].id);

                    // Check for duplicates BEFORE starting insertion
                    if (widgetId) {
                        const existingWidget = widgets.find(w => {
                            const wId = w.props.id || (w.props.channels?.[0]?.id);
                            return wId === widgetId;
                        });

                        const existingDOM = document.getElementById(widgetId);

                        if (existingWidget || (existingDOM && existingDOM.cabbageInstance)) {
                            console.warn(`WidgetManager.updateWidget: Widget ${widgetId} already exists, skipping duplicate insertion`);
                            console.warn(`  - Found in widgets array: ${!!existingWidget}`);
                            console.warn(`  - Found in DOM: ${!!existingDOM}`);
                            if (existingDOM) {
                                console.warn(`  - DOM element parent: ${existingDOM.parentElement?.id || existingDOM.parentElement?.tagName}`);
                                console.warn(`  - DOM element has cabbageInstance: ${!!existingDOM.cabbageInstance}`);
                            }
                            console.warn(`  - widgets.length: ${widgets.length}`);
                            console.warn(`  - MainForm exists: ${!!document.getElementById('MainForm')}`);
                            return;
                        }
                    }

                    // Check for pending insertion to prevent race conditions
                    if (widgetId && WidgetManager.pendingWidgets.has(widgetId)) {
                        console.warn(`WidgetManager.updateWidget: RACE CONDITION DETECTED! Widget ${widgetId} is already being inserted. Waiting for promise...`);
                        await WidgetManager.pendingWidgets.get(widgetId);
                        console.log(`WidgetManager.updateWidget: Widget ${widgetId} insertion promise resolved. Skipping duplicate insertion.`);
                        return;
                    }

                    // Track this insertion in pendingWidgets IMMEDIATELY to prevent TOCTOU race
                    // This must happen BEFORE any await or async operation
                    let resolveInsertion;
                    const insertionPromise = new Promise(resolve => { resolveInsertion = resolve; });
                    if (widgetId) {
                        WidgetManager.pendingWidgets.set(widgetId, insertionPromise);
                        console.log(`WidgetManager.updateWidget: Added ${widgetId} to pendingWidgets. Map size now: ${WidgetManager.pendingWidgets.size}`);
                    }

                    // If this is NOT a form widget and MainForm doesn't exist, queue it
                    if (p.type !== 'form' && !document.getElementById('MainForm')) {
                        if (!WidgetManager.pendingNonFormWidgets) {
                            WidgetManager.pendingNonFormWidgets = [];
                        }
                        console.log(`WidgetManager.updateWidget: MainForm not found, queueing ${p.type} widget ${widgetId}`);
                        WidgetManager.pendingNonFormWidgets.push(obj);
                        // Clean up pending flag since we're queueing instead of inserting
                        if (widgetId) {
                            resolveInsertion();
                            WidgetManager.pendingWidgets.delete(widgetId);
                        }
                        return;
                    }

                    console.log(`WidgetManager.updateWidget: Creating new widget of type ${p.type}`);

                    try {
                        await WidgetManager.insertWidget(p.type, p, obj.currentCsdPath);

                        // If this was a form widget and we have queued widgets, process them now
                        if (p.type === 'form' && WidgetManager.pendingNonFormWidgets && WidgetManager.pendingNonFormWidgets.length > 0) {
                            console.log(`WidgetManager.updateWidget: MainForm created, processing ${WidgetManager.pendingNonFormWidgets.length} queued widgets`);
                            const queuedWidgets = WidgetManager.pendingNonFormWidgets;
                            WidgetManager.pendingNonFormWidgets = [];
                            for (const queuedMessage of queuedWidgets) {
                                await WidgetManager.updateWidget(queuedMessage);
                            }
                        }
                    } finally {
                        if (widgetId) {
                            resolveInsertion();
                            WidgetManager.pendingWidgets.delete(widgetId);
                            console.log(`WidgetManager.updateWidget: Removed ${widgetId} from pendingWidgets. Map size now: ${WidgetManager.pendingWidgets.size}`);
                        }
                    }
                }
                else {
                    console.error("No type property found in data", p);
                }
            } catch (error) {
                console.error("Error parsing JSON widgetJson:", error, obj.widgetJson);
            }
        } else {
            // console.log(`WidgetManager.updateWidget: Widget was found and updated`);
        }
    }

}




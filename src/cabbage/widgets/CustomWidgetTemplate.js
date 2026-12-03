// MIT License
// Copyright (c) 2024 Rory Walsh
// See the LICENSE file for details.

import { Cabbage } from "cabbage";
import { CabbageUtils } from "cabbage/utils.js";

/**
 * Custom Widget Template Class
 *
 * This is a basic template for creating custom widgets in the Cabbage framework.
 * It provides the essential structure and methods needed for a widget to function
 * within the VS Code extension environment.
 *
 * STABLE IMPORTS: The `cabbage` and `cabbage/*` specifiers are provided by an
 * import map in the webview. Use them instead of relative paths so this file
 * works whether it lives directly in `widgets/` or in a category/kit subfolder.
 *
 * This template renders a simple rectangular shape based on the style properties
 * (backgroundColor, borderRadius, opacity).
 *
 * To create a new widget:
 * 1. Use the command "Cabbage: Create New Custom Widget" to scaffold this template
 * 2. Change the class name from CustomWidgetTemplate to your widget name
 * 3. Update the props object with your widget's default properties
 * 4. Implement getInnerHTML() to return your widget's HTML/SVG, or implement
 *    render() if the widget renders its own DOM in place
 * 5. Add any custom event listeners in mount() if needed
 * 6. If your widget receives value updates from Csound (via cabbageSetValue):
 *    - Access the value using: this.props.channels[0].range.value
 *    - Implement render() to redraw/rerender when the value changes
 * 7. Update the JSDoc comments to reflect your widget's purpose
 * 8. Test in VS Code; plugin export copies the custom widgets the instrument uses
 *
 * The framework assigns this.vscode and this.widgetDiv, and manages the
 * wrapper's pointer-events in performance mode. It calls getInnerHTML() (if
 * present) once during insertion, mount(widgetDiv, mode) once to attach the
 * widget and its listeners, render() whenever the widget needs to redraw, and
 * unmount() when the instance is discarded.
 */
export class CustomWidgetTemplate {
    /**
     * Creates a new instance of the Custom Widget Template.
     *
     * Initializes default properties including bounds, channels, style, and widget-specific
     * configuration. The props are wrapped with reactive proxies for automatic UI updates.
     */
    constructor() {
        /**
         * @typedef {Object} WidgetProps
         * @property {Object} bounds - Position and size of the widget
         * @property {number} bounds.top - Top position
         * @property {number} bounds.left - Left position
         * @property {number} bounds.width - Width of the widget
         * @property {number} bounds.height - Height of the widget
         * @property {Array} channels - Array of channel objects for data binding
         * @property {Object} channels[].range - Channel range (required for value updates)
         * @property {number} channels[].range.min - Minimum value
         * @property {number} channels[].range.max - Maximum value
         * @property {number} channels[].range.value - Current value
         * @property {number} channels[].range.defaultValue - Default value
         * @property {number} index - Unique index for the widget instance
         * @property {boolean} visible - Whether the widget is visible
         * @property {boolean} active - Whether the widget is interactive
         * @property {boolean} automatable - Whether the widget can be automated (enables DAW automation)
         * @property {string} type - The type identifier for the widget
         * @property {Object} style - Styling properties
         * @property {number} style.opacity - Opacity (0-1)
         * @property {number} style.borderRadius - Corner radius in pixels
         * @property {string} style.backgroundColor - Background color (hex or rgba)
         */

        // IMPORTANT: The range object is required for value updates to work.
        // The widgetManager updates channels[0].range.value when values arrive
        // from the backend via cabbageSetValue. Without it, value updates fail silently.
        /** @type {WidgetProps} */
        this.props = {
            "bounds": {
                "top": 0,
                "left": 0,
                "width": 100,
                "height": 30
            },
            "channels": [{
                "id": "customWidget",
                "event": "valueChanged",
                "range": {
                    "min": 0,
                    "max": 1,
                    "value": 0,
                    "defaultValue": 0
                }
            }],
            "zIndex": 0,
            "visible": true,
            "active": true,
            "automatable": false,
            "type": "customWidget",

            "persistence": {
                "preset": true,
                "session": true
            },

            "style": {
                "opacity": 1,
                "borderRadius": 4,
                "backgroundColor": "#cccccc"
            }
        };
        this.vscode = null;

        /** @type {HTMLElement|null} The widget's DOM element */
        this.widgetDiv = null;

        // Wrap props with reactive proxy to unify visible/active handling
        this.props = CabbageUtils.createReactiveProps(this, this.props);
    }


    /**
     * The mount() and render() hooks are optional.
     *
     * Implementing render() marks the widget as an "in-place renderer":
     * the framework calls it instead of replacing innerHTML on updates. This is
     * also the right hook for widgets that render with Preact, React, Web
     * Components, or any other DOM-based renderer. When render() exists,
     * getInnerHTML() may be omitted entirely.
     *
     * mount() is only for widgets that need one-time setup before the first
     * render(), such as creating a <canvas> and its 2D context. The framework
     * calls it once, after props are merged and after the wrapper is in the
     * document, so this.widgetDiv and the final bounds are available.
     */

    /*
    * Create the main canvas and drawing context.
    * This simplified template only creates a single onscreen canvas.
    *
    * @private
    */
    // mount() {
    //     this.canvas = document.createElement('canvas');
    //     this.ctx = this.canvas.getContext('2d');
    // }

    /**
     * Resize the drawing surface and redraw from props. The framework calls
     * this during insertion and whenever the widget needs to update in place.
     *
     * this.widgetDiv is assigned by the framework before the first call, so
     * there is no need to look the wrapper up with CabbageUtils.getWidgetDiv().
     * Do not attach event listeners here: mount() is called once, before the
     * first render.
     *
     * @public
     */
    // render() {
    //     const width = Number(this.props.bounds.width);
    //     const height = Number(this.props.bounds.height);

    //     // Resize canvas
    //     this.canvas.width = width;
    //     this.canvas.height = height;

    //     // Simple clear + fill (single rect) for template simplicity
    //     const ctx = this.ctx;
    //     ctx.clearRect(0, 0, width, height);
    //     ctx.globalAlpha = Number(this.props.style.opacity || 1);
    //     ctx.fillStyle = this.props.style.backgroundColor || '#cccccc';
    //     ctx.fillRect(0, 0, width, height);

    //     // Ensure the canvas is attached to the wrapper and follows visibility
    //     if (this.widgetDiv) {
    //         this.widgetDiv.innerHTML = '';
    //         this.canvas.style.position = 'absolute';
    //         this.canvas.style.left = '0px';
    //         this.canvas.style.top = '0px';
    //         this.canvas.style.width = width + 'px';
    //         this.canvas.style.height = height + 'px';
    //         this.canvas.style.display = this.props.visible ? 'block' : 'none';
    //         this.widgetDiv.appendChild(this.canvas);
    //     }
    // }

    /**
     * Attaches the widget to its wrapper and registers listeners.
     *
     * Called once, after props are merged and the wrapper is in the form.
     * `mode` is either `'edit'` or `'performance'`. Register listeners only for
     * the modes in which they should run; the framework handles dragging in
     * edit mode. `this.widgetDiv` and `this.vscode` are already assigned.
     *
     * @param {HTMLElement} widgetDiv - The widget's wrapper element
     * @param {'edit'|'performance'} mode - The current Cabbage mode
     */
    mount(widgetDiv, mode) {
        if (mode !== 'performance') {
            return;
        }

        widgetDiv.addEventListener("pointerdown", (evt) => {
            CabbageUtils.handleMouseDown(evt, this.props, this.parameterIndex, this.vscode);
        });
    }

    /**
     * Releases resources that outlive the widget's own DOM subtree.
     *
     * Optional. Implement this if mount() registers document/window listeners,
     * timers, observers or animation frames. Called once when the widget is
     * discarded; listeners attached to the widget's own subtree do not need
     * explicit cleanup.
     */
    // unmount() {
    //     window.removeEventListener(...);
    // }

    /**
     * Generates the inner HTML for the widget.
     *
     * This method returns a simple SVG shape based on the style properties.
     * Override this method to implement your widget's visual appearance.
     *
     * Optional when render() is implemented: widgets that render their
     * own DOM can omit this method and let render() create the content.
     *
     * @returns {string} The HTML/SVG markup for the widget
     */
    getInnerHTML() {
        return `
            <div style="position: relative; width: 100%; height: 100%; opacity: ${this.props.style.opacity}; display: ${this.props.visible ? 'block' : 'none'};">
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${this.props.bounds.width} ${this.props.bounds.height}" width="100%" height="100%" preserveAspectRatio="none"
                     style="position: absolute; top: 0; left: 0;">
                    <!-- Keep this in sync with the wrapper. An explicit "all" would override the
                         wrapper's pointer-events: none and stop active:false passing clicks through. -->
                    <rect width="${this.props.bounds.width}" height="${this.props.bounds.height}" x="0" y="0"
                          rx="${this.props.style.borderRadius}" ry="${this.props.style.borderRadius}"
                          fill="${this.props.style.backgroundColor}"
                          pointer-events="${this.props.visible && this.props.active ? 'all' : 'none'}"></rect>
                </svg>
            </div>
        `;
    }
}
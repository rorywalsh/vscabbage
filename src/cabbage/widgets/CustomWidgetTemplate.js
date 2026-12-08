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
 * 3. Declare your props, including the common backend fields (type, visible, active, etc.)
 * 4. Implement render() to create/update the widget's inner DOM. Simple HTML/SVG
 *    widgets can use toHTML() as a private markup builder
 * 5. Add any custom event listeners in mount() if needed
 * 6. If your widget receives value updates from Csound (via cabbageSetValue):
 *    - Access the value using: this.props.channels[0].range.value
 *    - render(changedProps) is called after the props have been updated
 * 7. Update the JSDoc comments to reflect your widget's purpose
 * 8. Test in VS Code; plugin export copies the custom widgets the instrument uses
 *
 * The framework assigns this.vscode and this.widgetDiv, supplies common props,
 * installs the reactive proxy, and manages wrapper pointer-events. It calls
 * mount(widgetDiv, mode) once to attach the widget and its listeners, render()
 * whenever the widget needs to draw/update, and unmount() when it is discarded.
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
            "zIndex": 0,
            "visible": true,
            "active": true,
            "persistence": { "preset": true, "session": true },
            "type": "customWidget",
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
            "automatable": false,
            "style": {
                "opacity": 1,
                "borderRadius": 4,
                "backgroundColor": "#cccccc"
            }
        };
        this.vscode = null;

        /** @type {HTMLElement|null} The widget's DOM element */
        this.widgetDiv = null;
    }


    /**
     * The mount(), render() and unmount() hooks are optional.
     *
     * render(changedProps) owns the widget's inner DOM. It is called after
     * insertion and whenever props change. `changedProps` is undefined for a
     * full render, or an array of changed top-level prop names such as
     * ['bounds', 'style'] or ['value'].
     *
     * This is also the right hook for widgets that render with Preact, React,
     * Web Components, or any other DOM-based renderer.
     *
     * mount() is only for one-time setup before the first render(), such as
     * creating a <canvas> and its 2D context, or registering listeners. The
     * framework calls it once, after props are merged and after the wrapper is
     * in the document, so this.widgetDiv and the final bounds are available.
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
     * this during insertion and whenever the widget needs to update.
     *
     * this.widgetDiv is assigned by the framework before the first call, so
     * there is no need to look the wrapper up with CabbageUtils.getWidgetDiv().
     * Do not attach event listeners here: mount() is called once, before the
     * first render.
     *
     * @public
     * @param {string[]|undefined} changedProps
     */
    // render(changedProps) {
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
     * Builds the markup for the widget.
     *
     * Widgets that build their DOM as a string can return it here and let
     * render() assign it. Widgets that create DOM nodes directly can ignore
     * this helper and do all their work in render().
     *
     * @returns {string} The HTML/SVG markup for the widget
     */
    toHTML() {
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
    render(changedProps) {
        this.widgetDiv.innerHTML = this.toHTML();
    }
}
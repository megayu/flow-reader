import { Deferred, isXml, parse } from './core'
import Path from './path'

// Retain only a weight for cache eviction, never the source string itself.
export const documentSourceBytes = new WeakMap<Document, number>()

export type RequestResponse = Document | Blob | ArrayBuffer | string | unknown
export type Request = typeof request

function request(
  url: string,
  type: 'xml' | 'opf' | 'ncx' | 'xhtml' | 'html' | 'htm',
  withCredentials?: boolean,
  headers?: Record<string, string>,
): Promise<Document>
function request(
  url: string,
  type: 'blob',
  withCredentials?: boolean,
  headers?: Record<string, string>,
): Promise<Blob>
function request(
  url: string,
  type: 'binary',
  withCredentials?: boolean,
  headers?: Record<string, string>,
): Promise<ArrayBuffer>
function request(
  url: string,
  type: 'text',
  withCredentials?: boolean,
  headers?: Record<string, string>,
): Promise<string>
function request(
  url: string,
  type?: string | null,
  withCredentials?: boolean,
  headers?: Record<string, string>,
): Promise<unknown>
function request(
  url: string,
  type?: string | null,
  withCredentials?: boolean,
  headers?: Record<string, string>,
) {
  var supportsURL = typeof window != 'undefined' ? window.URL : false
  var BLOB_RESPONSE: XMLHttpRequestResponseType = supportsURL
    ? 'blob'
    : 'arraybuffer'

  var deferred = new Deferred<unknown>()

  var xhr = new XMLHttpRequest()

  //-- Check from PDF.js:
  //   https://github.com/mozilla/pdf.js/blob/master/web/compatibility.js
  var xhrPrototype = XMLHttpRequest.prototype

  var header

  if (!('overrideMimeType' in xhrPrototype)) {
    // IE10 might have response, but not overrideMimeType
    Object.defineProperty(xhrPrototype, 'overrideMimeType', {
      value: function xmlHttpRequestOverrideMimeType() {},
    })
  }

  if (withCredentials) {
    xhr.withCredentials = true
  }

  xhr.onreadystatechange = handler
  xhr.onerror = err

  xhr.open('GET', url, true)

  for (header in headers) {
    xhr.setRequestHeader(header, headers![header]!)
  }

  if (type == 'json') {
    xhr.setRequestHeader('Accept', 'application/json')
  }

  // If type isn"t set, determine it from the file extension
  if (!type) {
    type = new Path(url).extension
  }

  if (type == 'blob') {
    xhr.responseType = BLOB_RESPONSE
  }

  if (isXml(type!)) {
    // xhr.responseType = "document";
    xhr.overrideMimeType('text/xml') // for OPF parsing
  }

  if (type == 'xhtml') {
    // xhr.responseType = "document";
  }

  if (type == 'html' || type == 'htm') {
    // xhr.responseType = "document";
  }

  if (type == 'binary') {
    xhr.responseType = 'arraybuffer'
  }

  xhr.send()

  function err(e: ProgressEvent) {
    deferred.reject(e)
  }

  function handler(this: XMLHttpRequest) {
    if (this.readyState === XMLHttpRequest.DONE) {
      var responseXML: Document | false | null = false

      if (this.responseType === '' || this.responseType === 'document') {
        responseXML = this.responseXML
      }

      if (this.status === 200 || this.status === 0 || responseXML) {
        //-- Firefox is reporting 0 for blob urls
        var r

        if (!this.response && !responseXML) {
          deferred.reject({
            status: this.status,
            message: 'Empty Response',
            stack: new Error().stack,
          })
          return deferred.promise
        }

        if (this.status === 403) {
          deferred.reject({
            status: this.status,
            response: this.response,
            message: 'Forbidden',
            stack: new Error().stack,
          })
          return deferred.promise
        }
        if (type === 'json') {
          try {
            r = JSON.parse(this.response)
          } catch (error) {
            deferred.reject(error)
            return
          }
        } else if (responseXML) {
          r = this.responseXML
        } else if (isXml(type!)) {
          // xhr.overrideMimeType("text/xml"); // for OPF parsing
          // If this.responseXML wasn't set, try to parse using a DOMParser from text
          r = parse(this.response, 'text/xml')
        } else if (type == 'xhtml') {
          r = parse(this.response, 'application/xhtml+xml')
        } else if (type == 'html' || type == 'htm') {
          r = parse(this.response, 'text/html')
        } else if (type == 'blob') {
          if (supportsURL) {
            r = this.response
          } else {
            //-- Safari doesn't support responseType blob, so create a blob from arraybuffer
            r = new Blob([this.response])
          }
        } else {
          r = this.response
        }

        if (r instanceof Document && typeof this.response === 'string') {
          documentSourceBytes.set(r, this.response.length * 2)
        }
        deferred.resolve(r)
      } else {
        deferred.reject({
          status: this.status,
          message: this.response,
          stack: new Error().stack,
        })
      }
    }
  }

  return deferred.promise
}

export default request
